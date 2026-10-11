import { Fragment, useEffect, useState } from "react";
import type { ThemedToken } from "shiki/core";
import {
  codeTheme,
  loadCodeHighlighter,
  tokenStyle,
} from "../workspace/code-highlighter";
import { codeLanguageForName } from "../workspace/source-language";

export function HighlightedCode({
  source,
  language,
  className,
}: {
  source: string;
  language: string;
  className?: string;
}) {
  const [result, setResult] = useState<{
    source: string;
    language: string;
    tokens: ThemedToken[];
  } | null>(null);
  useEffect(() => {
    let active = true;
    const definition = codeLanguageForName(language);
    const loading = loadCodeHighlighter(language);
    if (definition && loading)
      void loading
        .then((highlighter) => {
          if (active)
            setResult({
              source,
              language,
              tokens: highlighter
                .codeToTokensBase(source, {
                  lang: definition.grammar,
                  theme: codeTheme,
                })
                .flat()
                .filter((token) => token.content.length > 0),
            });
        })
        .catch(() => {
          if (active) setResult(null);
        });
    return () => {
      active = false;
    };
  }, [source, language]);
  const tokens =
    result?.source === source && result.language === language
      ? result.tokens
      : null;
  let end = 0;
  const content = tokens?.map((token) => {
    const before = source.slice(end, token.offset);
    end = token.offset + token.content.length;
    return (
      <Fragment key={token.offset}>
        {before}
        <span className="slate-code-token" style={tokenStyle(token)}>
          {token.content}
        </span>
      </Fragment>
    );
  });
  return (
    <code className={className}>
      {content}
      {source.slice(end)}
    </code>
  );
}
