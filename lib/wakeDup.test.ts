// AGT-448 (D-070): what counts as a wake reply that only retells its card, and
// the note refusal in a wake that no longer asks the user to repeat.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { remember, rememberArgs } from "./tasks.ts";
import { carries, checkCarries, numbersOf, repeatsCard, wakeRepeat } from "./wakeDup.ts";

const CARD = {
  text: "Totals.\n\n| Item | Sum |\n|---|---|\n| **Item A** | 1 351,75 |\n| Item B | 220.10 |\n| Item C | 75.00 |",
};

test("numbers and rows are compared after NBSP, decimal comma and bold are cleaned", () => {
  expect(numbersOf("1 351,75 and 1351.75, `9999` 7")).toEqual(["1351.75", "1351.75"]);
  const reply =
    "Sums:\n\n| Item | Sum |\n|---|---|\n| Item A | 1351.75 |\n| Item B | 220.10 |\n| Item C | 75.00 |";
  // "1351.75" in a cell is another row text than "1 351,75": rows match only as written.
  expect(wakeRepeat(reply, CARD)).toMatchObject({
    rows: 3,
    rowsCovered: 2,
    nums: 3,
    numsCovered: 3,
  });
  expect(repeatsCard(wakeRepeat(reply, CARD))).toBe(false);
  const same = CARD.text.replace("**Item A**", "Item A").replace("1 351,75", "1 351,75");
  expect(repeatsCard(wakeRepeat(same, CARD))).toBe(true);
  // A new number, a link or a question makes it more than a retelling.
  expect(repeatsCard(wakeRepeat(`${same}\n\nTotal 9 100.00, 4 200.00, 1 700.00`, CARD))).toBe(
    false,
  );
  expect(repeatsCard(wakeRepeat(`${same}\n\nhttps://example.com/x`, CARD))).toBe(false);
  expect(repeatsCard(wakeRepeat(`${same}\n\nFile it?`, CARD))).toBe(false);
});

test("a note refused in a wake keeps working notes and never asks the user to repeat", async () => {
  const { rt } = await fakeRuntime({});
  rt.store.require("s").agent.frontDesk.turnEntryId = "wake:t_test01:1";
  const note = remember(
    rt,
    "s",
    rememberArgs({ target: "note", op: "add", text: "Item A first." }),
  );
  await expect(note).rejects.toThrow(/Do not ask the user to repeat/);
  await expect(note).rejects.not.toThrow(/or ask the user/);
  await remember(rt, "s", rememberArgs({ target: "working", op: "append", text: "Item A first" }));
  expect(await rt.store.readFileText("s", "state")).toContain("Item A first");
});

test("AGT-647: carries folds 22–28% fact-carrying summaries and keeps factless meta-replies and acks full", () => {
  // Twelve anonymized fixtures mirroring the 12 live 22–28% duplicate shapes (EN + RU).
  const duplicates: Array<{ card: string; reply: string; files?: string[] }> = [
    {
      // 1. Translation question (~28%, stem overlap without repeating numbers)
      card: `Проверка входящего сообщения от Клиента А по переводу документов. Клиент уточняет сроки заверения переводов и стоимость апостиля для полного комплекта бумаг. ${"Подробности переписки и уточнения по формату документов. ".repeat(6)}`,
      reply:
        "Клиент А спрашивает сроки заверения переводов и стоимость апостиля по комплекту документов.",
    },
    {
      // 2. Certificate update (~25%, date + stems)
      card: `Обновление по справке о несудимости для Клиента А от 25.12.2026. Оригинал получен в консульстве, требуется скан с печатью до 29.12. ${"Дополнительные детали проверки и список вложений. ".repeat(15)}`,
      reply:
        "По Клиенту А: справка о несудимости от 25.12 получена, нужен скан с печатью до 29.12.",
    },
    {
      // 3. Company invoices (~27%, numbers + stems)
      card: `Выставлены счета ООО «Север» за декабрь: 48 500 руб и 12 300 руб по двум заявкам Клиента Б. Оплата ожидается до 28.12. ${"Расшифровка позиций по акту и реквизитам. ".repeat(20)}`,
      reply: "Счета ООО «Север» по Клиенту Б: 48 500 и 12 300 руб, срок оплаты до 28.12.",
    },
    {
      // 4. Document scan (~25%, number + stems)
      card: `Получен скан паспорта Клиента В (серия 4509, срок действия до 14.08.2032). Качество разворота проверено, можно прикладывать к пакету. ${"Технические детали скана и страниц. ".repeat(10)}`,
      reply: "Скан паспорта Клиента В (серия 4509, до 14.08.2032) проверен и готов к пакету.",
    },
    {
      // 5. Bank statements (~23%, numbers + stems)
      card: `Сверка выписок Банка Альфа и Банка Бета для Клиента Г: остаток 15 420 EUR на 23.12.2026, расхождений нет. ${"Детализация операций за последние три месяца. ".repeat(22)}`,
      reply:
        "Выписки Клиента Г (Банк Альфа и Банк Бета) сверены: остаток 15 420 EUR на 23.12, всё сходится.",
    },
    {
      // 6. ISO date normalized to DD.MM (~24%)
      card: `Scheduled appointment confirmed for 2026-12-27 at Office North, reference 88412. ${"Full checklist of required originals and copies. ".repeat(14)}`,
      reply: "Appointment confirmed for 27.12 at Office North (ref 88412).",
    },
    {
      // 7. Issue key anchor (~22%)
      card: `Audit of ticket PROJ-419 completed: two broken links found in the navigation menu and one missing redirect. ${"Detailed trace of each crawled page. ".repeat(18)}`,
      reply: "PROJ-419 audit done: 2 broken links and 1 missing redirect.",
    },
    {
      // 8. URL anchor (~25%)
      card: `Published staging preview at https://preview.example.com/build-77 with all checks passing. ${"Build output and asset sizes listed below. ".repeat(14)}`,
      reply: "Staging is live at https://preview.example.com/build-77, checks passed.",
    },
    {
      // 9. File path anchor from card.files (~24%)
      card: `Quarterly budget spreadsheet updated with revised travel and software lines. ${"Line-by-line variance notes for Q4. ".repeat(14)}`,
      files: ["Q4 Budget /reports/q4-budget.xlsx"],
      reply: "Updated Q4 budget saved in /reports/q4-budget.xlsx.",
    },
    {
      // 10. Family schedule reminder (~26%)
      card: `Напоминание: тренировка в субботу 26.12 перенесена с 10:00 на 11:30 в зал № 4. ${"Комментарий тренера и список экипировки. ".repeat(12)}`,
      reply: "Тренировка 26.12 перенесена на 11:30 (зал № 4).",
    },
    {
      // 11. Monthly expense summary (~23%)
      card: `Monthly card spending reached 3 420.50 EUR across 18 transactions; utilities 410.00 EUR, groceries 890.20 EUR. ${"Category breakdown and merchant list. ".repeat(16)}`,
      reply: "Monthly spending is 3 420.50 EUR (groceries 890.20, utilities 410.00).",
    },
    {
      // 12. Release status summary (~25%)
      card: `Release 0.11.4 passed all 2500 checks in 11 seconds with zero warnings. ${"Per-suite timing breakdown and lint summary. ".repeat(14)}`,
      reply: "Release 0.11.4 is green: 2500 checks passed in 11s.",
    },
  ];
  for (const fx of duplicates) {
    const res = checkCarries(fx.reply, { text: fx.card, files: fx.files });
    expect(res.carries).toBe(true);
    expect(res.anchors).toBeGreaterThan(0);
    expect(res.covered).toBeGreaterThan(0);
  }

  // Meta-reply without transferring facts (25.12 08:05 payment shape) must NOT fold.
  const paymentCard =
    "Поступила оплата 1404 USDT от Клиента Д по транзакции 0x99ab12 (25.12.2026). Подтверждение сети получено, баланс обновлён. " +
    "Детали перевода и сверки. ".repeat(12);
  expect(carries("Передал в тред кейса, дальше проверят и ответят.", { text: paymentCard })).toBe(
    false,
  );
  expect(carries("Forwarded to the thread for follow-up.", { text: paymentCard })).toBe(false);

  // Bare acknowledgements, empty, and [[silent]] must NOT fold.
  for (const ack of ["", "[[silent]]", "OK", "Got it", "Accepted", "Понял", "Принято", "Готово."]) {
    expect(carries(ack, { text: paymentCard })).toBe(false);
  }
});
