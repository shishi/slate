import {
  type CssNode,
  find,
  type List,
  type ListItem,
  parse,
  walk,
} from "css-tree";

// Browsers drop only the rule or declaration they cannot parse, so one bad selector must not discard a
// whole saved page's stylesheet. css-tree keeps such parts as Raw text, and Raw text is emitted without
// the URL rewriting the callers rely on. A Raw part therefore becomes nested rules when it parses as
// rules (CSS nesting without `&`), and is otherwise removed with its rule or declaration.
export function parseCss(source: string): CssNode {
  const tree = parse(source, { parseCustomProperty: true });
  walk(tree, function (node, item, list) {
    if (node.type === "Block") {
      node.children.forEach((child, childItem, children) => {
        if (child.type === "Raw")
          replaceWithRules(child.value, childItem, children);
      });
      return;
    }
    const head =
      node.type === "Rule" || node.type === "Atrule"
        ? node.prelude
        : node.type === "Declaration"
          ? node.value
          : null;
    if (head && find(head, (child) => child.type === "Raw")) {
      list?.remove(item);
      return this.skip;
    }
    if (node.type === "Raw") {
      if (!list) throw new Error("css_unparsed_text");
      list.remove(item);
    }
  });
  return tree;
}

function replaceWithRules(
  text: string,
  item: ListItem<CssNode>,
  list: List<CssNode>,
): void {
  const parsed = parse(text, { parseCustomProperty: true });
  if (parsed.type === "StyleSheet")
    for (const rule of parsed.children)
      if (rule.type === "Rule" || rule.type === "Atrule")
        list.insert(list.createItem(rule), item);
  list.remove(item);
}
