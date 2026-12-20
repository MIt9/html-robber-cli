import { expect, test } from "bun:test";
import { classify } from "../src/rules";

for (const name of ["buy", "purchase", "pay", "checkout", "order", "place order", "subscribe", "unsubscribe", "delete", "remove", "destroy", "cancel", "send", "post", "publish", "submit", "confirm", "approve", "accept", "transfer", "withdraw", "donate", "logout", "log out", "sign out", "deactivate", "close account", "apply", "Apply now", "подати", "Подати заявку", "податися", "податись", "подайте", "подайся", "подайтеся", "Відгукнутися", "Відгукнутись", "Відгукніться", "Откликнуться", "Подать заявку", "податься", "купити", "придбати", "оплатити", "сплатити", "замовити", "оформити", "підписатися", "відписатися", "видалити", "прибрати", "скасувати", "надіслати", "відправити", "опублікувати", "підтвердити", "погодитися", "переказати", "вийти", "деактивувати", "купить", "оплатить", "заказать", "оформить", "подписаться", "отписаться", "удалить", "отменить", "отправить", "опубликовать", "подтвердить", "перевести", "выйти", "деактивировать"]) {
  test(`risky click ${name}`, () => expect(classify({ action: "click", tag: "button", name }).sideEffect).toBe(true));
}
for (const name of ["Sender", "Postal code", "Ordered list", "Order history", "Posts", "Search", "Show more", "Next", "Filter", "Cancellation policy", "Pay rates", "Applied filters", "Відгуки", "Податки", "Подарунки", "Отклики"]) {
  test(`read-only ${name}`, () => expect(classify({ action: "follow", tag: "a", name }).sideEffect).toBe(false));
}
test("forms and actions", () => {
  expect(classify({ action: "fill", tag: "input", name: "Delete" }).sideEffect).toBe(false);
  expect(classify({ action: "upload", tag: "input" }).sideEffect).toBe(true);
  expect(classify({ action: "submit", tag: "form", form: { method: "POST" } }).reasons).toContain("form method POST");
  expect(classify({ action: "submit", tag: "form", form: {} }).sideEffect).toBe(false);
  expect(classify({ action: "click", tag: "button", form: { method: "post" } }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "button" }).sideEffect).toBe(false);
  expect(classify({ action: "click", tag: "input", type: "submit", form: { method: "GET" }, name: "Search" }).sideEffect).toBe(false);
  expect(classify({ action: "follow", tag: "a", href: "  JaVaScRiPt:void(0)" }).sideEffect).toBe(true);
  expect(classify({ action: "follow", tag: "a", href: "/logout" }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "button", name: "  SEND message " }).sideEffect).toBe(true);
});
test("apply buttons without a POST submit", () => {
  expect(classify({ action: "click", tag: "button", type: "button", name: "Apply" }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "button", type: "submit", form: { method: "GET" }, name: "Відгукнутися" }).sideEffect).toBe(true);
});
test("word forms and link noun phrases", () => {
  expect(classify({ action: "click", tag: "button", name: "Deleting account" }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "button", name: "Deleted items" }).sideEffect).toBe(true);
  expect(classify({ action: "follow", tag: "a", name: "Order details" }).sideEffect).toBe(false);
  expect(classify({ action: "follow", tag: "a", name: "Delete account" }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "button", name: "Delete", form: { method: "POST" }, type: "submit" }).reasons).toContain("form method POST");
  expect(classify({ action: "click", tag: "input", type: "image", form: { method: "POST" } }).sideEffect).toBe(true);
  expect(classify({ action: "submit", tag: "form", form: { method: "GET", action: "https://shop.test/account/delete" } }).sideEffect).toBe(true);
  expect(classify({ action: "click", tag: "a", href: "https://shop.test/logout" }).sideEffect).toBe(true);
});
test("press: only activating key presses are side effects, by the same rules as click/submit", () => {
  const p = (t: object) => classify({ action: "press", ...t } as any);
  expect(p({ key: "a", tag: "input", name: "Post title", form: { method: "POST" } }).sideEffect).toBe(false);
  expect(p({ key: ",", tag: "input", name: "Tags" }).sideEffect).toBe(false);
  expect(p({ key: "Enter", tag: "input", type: "text", name: "Tags" }).sideEffect).toBe(false); // no form
  expect(p({ key: "Enter", tag: "input", type: "text", name: "Tags", form: { method: "GET" } }).sideEffect).toBe(false);
  expect(p({ key: "Enter", tag: "input", type: "text", name: "Title", form: { method: "POST" } }).reasons).toContain("form method POST");
  expect(p({ key: "Enter", tag: "textarea", form: { method: "POST" } }).sideEffect).toBe(false);
  expect(p({ key: "Enter", tag: "button", type: "button", name: "Delete" }).sideEffect).toBe(true);
  expect(p({ key: "Space", tag: "button", type: "button", name: "Delete" }).sideEffect).toBe(true);
  expect(p({ key: "Space", tag: "input", type: "text", name: "Delete", form: { method: "POST" } }).sideEffect).toBe(false);
  expect(p({ key: "Enter", tag: "a", href: "/logout" }).sideEffect).toBe(true);
  expect(p({ key: "Tab", tag: "button", type: "submit", form: { method: "POST" } }).sideEffect).toBe(false);
});
