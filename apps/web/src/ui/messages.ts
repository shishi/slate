import { en } from "./en";
import { ja } from "./ja";
import { language } from "./language";

type Translated<T> = T extends string
  ? string
  : T extends (...args: infer Args) => string
    ? (...args: Args) => string
    : { readonly [Key in keyof T]: Translated<T[Key]> };

/** The Japanese text defines the keys. Other languages must have them all. */
export type Messages = Translated<typeof ja>;

export const messages: Messages = language === "ja" ? ja : en;
