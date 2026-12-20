export type Action = "follow" | "click" | "fill" | "submit" | "upload" | "press";
export type Target = { action: Action; key?: string; tag: string; type?: string; role?: string; name?: string; href?: string; form?: { method?: string; action?: string } };

const words = "place order|log out|sign out|close account|buy|purchase|pay|checkout|order|subscribe|unsubscribe|delete|remove|destroy|cancel|send|post|publish|submit|confirm|approve|accept|transfer|withdraw|donate|logout|deactivate|apply|купити|придбати|оплатити|сплатити|замовити|оформити|підписатися|відписатися|видалити|прибрати|скасувати|надіслати|відправити|опублікувати|підтвердити|погодитися|переказати|вийти|деактивувати|подати|податися|податись|подайте|подайся|подайтеся|купить|оплатить|заказать|оформить|подписаться|отписаться|удалить|отменить|отправить|опубликовать|подтвердить|перевести|выйти|деактивировать|подать|податься".split("|");
const stems = ["видал", "удал", "оплат", "відгукн", "откликн"];
const boundary = "[\\p{L}\\p{N}_]";

/** Classify whether an action can change remote state. */
export function classify(t: Target): { sideEffect: boolean; reasons: string[] } {
  if (t.action === "fill") return { sideEffect: false, reasons: [] };
  const reasons: string[] = [];
  if (t.action === "upload") reasons.push("upload");
  const clickLike = (t.tag === "button" || t.tag === "input") && (t.type === "submit" || t.type === "image" || (t.tag === "button" && !t.type && !!t.form));
  // A key press only matters when it activates something: Enter on a link/button or in a form field (implicit submit), Space on a button.
  const btn = t.tag === "button" || (t.tag === "input" && ["submit", "image", "button", "reset"].includes(t.type ?? ""));
  const enter = t.key === "Enter", activates = t.action === "press" && ((enter && (btn || t.tag === "a" || (t.tag === "input" && !!t.form))) || (t.key === "Space" && btn));
  if (t.action === "press" && !activates) return { sideEffect: false, reasons: [] };
  const submit = t.action === "submit" || ((t.action === "click" || activates) && clickLike) || (activates && enter && t.tag === "input" && !!t.form);
  const method = (t.form?.method?.trim() || "GET").toUpperCase();
  if (submit && method !== "GET") reasons.push(`form method ${method}`);
  if (t.action === "follow" && /^\s*javascript:/i.test(t.href ?? "")) reasons.push("javascript URL");
  let href = t.href ?? (submit ? t.form?.action ?? "" : "");
  try { const url = new URL(href, "https://example.invalid"); href = decodeURIComponent(url.pathname + url.search); } catch { /* use original */ }
  const name = (t.name ?? "").trim().replace(/\s+/g, " ");
  // Common destination nouns after an ambiguous verb indicate a read-only link.
  const safeName = t.action === "follow" && /^(?:order|pay|cancel|cancellation|post)(?:s)?\s+(?:history|details|status|policy|rates|information|settings|list)\b/i.test(name);
  for (const word of [...words, ...stems]) {
    const suffix = stems.includes(word) ? `${boundary}*` : "";
    const pattern = new RegExp(`(?<!${boundary})${word.replace(/ /g, "\\s+")}${suffix}(?!${boundary})`, "iu");
    if ((!safeName && pattern.test(name)) || pattern.test(href)) reasons.push(`keyword: ${word}`);
  }
  if (/\bdelet(?:ed|ing|es)\b/i.test(name) || /\bdelet(?:ed|ing|es)\b/i.test(href)) reasons.push("keyword: delet");
  return { sideEffect: reasons.length > 0, reasons };
}
