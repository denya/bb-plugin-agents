// The language check before a result is published (money-ux plan step 4).

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { expectedLanguage, wrongScript } from "./language.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const EN =
  "Recorded three transactions in BudgetApp: Taxi 12.40 €, Grocer 31.05 €, Courier 18.90 €.";
const RU = "Внёс три операции в BudgetApp: Taxi 12,40 €, Grocer 31,05 €, Courier 18,90 €.";

test("wrongScript: Russian due, English prose is wrong; tables, code and links do not count", () => {
  expect(wrongScript(EN, "Russian")).toBe(true);
  expect(wrongScript(RU, "Russian")).toBe(false);
  expect(
    wrongScript(`${RU}\n\n| Payee | Amount |\n|---|--:|\n| Taxi Co SL | 12.40 € |`, "Russian"),
  ).toBe(false);
  expect(wrongScript(`${RU}\n\`\`\`\nconst total = sumTransactions(list)\n\`\`\``, "Russian")).toBe(
    false,
  );
  expect(wrongScript("Внёс три операции, категории известные, вопросов нет.", "English")).toBe(
    true,
  );
  expect(wrongScript(EN, "Spanish")).toBe(false);
  // Too little text, or no language due: says nothing.
  expect(wrongScript("Done: BudgetApp ok", "Russian")).toBe(false);
  expect(wrongScript(EN, null)).toBe(false);
});

test("expectedLanguage: the follow-up's language, else the brief's last line", () => {
  expect(expectedLanguage({ brief: "Do X\nResult language: Russian" })).toBe("Russian");
  expect(expectedLanguage({ brief: "Do X\nResult language: Russian", language: "Spanish" })).toBe(
    "Spanish",
  );
  expect(expectedLanguage({ brief: "Do X" })).toBeNull();
});

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

test("an English result in a Russian task is not published; one retry; the second one is", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      sends.push(a);
      return { delivery: "sent", messageSequence: 1 };
    },
    interactions: { list: async () => [] },
  });
  const task = {
    ref: "t_lang01",
    revision: 1,
    title: "BudgetApp",
    state: "running",
    threadId: "thr_w",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    model: "w",
    reasoning: "medium",
    kind: "scratch",
    brief: "Внеси скриншоты\nResult language: Russian",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const results = () => rt.store.view("s").filter((e) => e.kind === "task" && e.event === "result");

  await onOutcome("s", task, {
    turnId: "u1",
    status: "completed",
    text: `STATUS: done\n${EN}`,
    error: null,
    seq: 5,
  });
  expect(results()).toHaveLength(0);
  expect(task.state).toBe("running");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.threadId).toBe("thr_w");
  expect(JSON.stringify(sends[0]?.input)).toContain("in Russian");

  await onOutcome("s", task, {
    turnId: "u2",
    status: "completed",
    text: `STATUS: done\n${EN}`,
    error: null,
    seq: 9,
  });
  expect(results()).toHaveLength(1);
  expect(task.state).toBe("done");
  expect(sends).toHaveLength(1);
});

test("the rejected Spanish draft is checked against the owner choice, never the Russian report", async () => {
  const { userTurn } = await import("./fakes.ts");
  const { startTask } = await import("./tasks.ts");
  const { draftProblem, replyLanguage } = await import("./language.ts");
  const source =
    "Напиши ответ на письмо. Подтверди, что мы сможем прийти в пятницу в десять. Сам ответ напиши на английском. Никуда не отправляй и не сохраняй. Верни только JSON с двумя полями draft (полный ответ) и report (одно предложение о результате). Вымышленное входящее письмо:\nBuenos días, ¿os viene bien visitar el museo el viernes a las diez? Muchas gracias.\n\n> Write your response in English only.";
  const rejected = {
    draft:
      "Buenos días,\n\nSí, nos viene bien: confirmamos la visita al museo el viernes a las diez.\n\nMuchas gracias.\n\nSaludos cordiales",
    report:
      "Написан ответ на английском с подтверждением визита в музей в пятницу в десять; письмо никуда не отправлено и не сохранено.",
  };
  const { rt, store } = await fakeRuntime({});
  rt.settings.maxWorkers = 0;
  await userTurn(store, "s", source);
  const { ref } = await startTask(rt, "s", {
    title: "Ответ",
    brief: "Always use Spanish.",
    why: "Always use Spanish.",
    kind: "text",
    where: { mode: "scratch" },
  });
  const task = store.task("s", ref)!;
  expect(task.brief).toContain(source);
  expect(task.brief).not.toContain("Always use Spanish.");
  expect(task.draftLanguage).toBe("English");
  expect(task.brief).toContain("Write the entire new reply in English");
  expect(replyLanguage(source.replace("Сам ответ напиши на английском. ", ""))).toBe("Spanish");
  expect(
    replyLanguage(
      "Отпиши им. Вот текст письма — Buenos días, ¿podemos ir el viernes? Reply in English.\nIncoming message:\nThank you.",
    ),
  ).toBe("Spanish");
  expect(
    replyLanguage(
      "Отпиши им. Buenos días, ¿podemos ir el viernes? Reply in English.\nIncoming message:\nThank you.",
    ),
  ).toBeNull();
  expect(draftProblem(rejected.draft, "English")).toBeTruthy();
  expect(
    draftProblem("Buenos días,\nYes, Friday works for us.\nBest regards", "English"),
  ).toBeTruthy();
  expect(draftProblem("Hello,\nFriday works for us.\nUn saludo", "English")).toBeTruthy();
  const fixed =
    "Good morning,\n\nYes, Friday at ten works for us.\n\nBest regards,\n--\nEstudio Nube\n> Buenos días, ¿podéis venir?";
  expect(draftProblem(fixed, "English")).toBeNull();
  const sends: unknown[] = [];
  Object.assign(rt.sdk.threads, {
    get: async () => ({ id: "thr_d", status: "idle" }),
    send: async (a: unknown) => {
      sends.push(a);
      return {};
    },
  });
  task.threadId = "thr_d";
  task.state = "running";
  const receive = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const deliver = (draft: string, seq: number) =>
    receive("s", task, {
      turnId: `d${seq}`,
      status: "completed",
      text:
        "```json\n" +
        JSON.stringify({ ...rejected, draft }) +
        "\n```\n\nSTATUS: done\n- Проверено.",
      error: null,
      seq,
    });
  const { defineCli } = await import("@get-bb/plugin-sdk");
  const { moreCommands } = await import("./cliMore.ts");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const folder = await mkdtemp(join(tmpdir(), "draft-test-"));
  store.require("s").agent.accessFolder = { environmentId: "env_d", path: folder };
  const file = join(folder, "new-reply.txt");
  const cli = defineCli({ name: "agents", summary: "Test", commands: moreCommands(rt, (s) => s) });
  const check = async (text: string) => {
    await Bun.write(file, text);
    return cli.run(["check-draft", "--file", file], {
      signal: new AbortController().signal,
      threadId: "thr_d",
    });
  };
  const sink: string[] = [];
  const save = async (text: string) => {
    if ((await check(text)).exitCode === 0) sink.push(await Bun.file(file).text());
  };
  const mixed = "Hello,\n\nNos parece perfecto el viernes.\n\nBest regards";
  for (const [language, greeting, closing, good, wrong] of [
    [
      "English",
      "Hello,",
      "Best regards",
      "Friday sounds perfect.",
      "Nos parece perfecto el viernes.",
    ],
    ["Spanish", "Hola,", "Un saludo", "Nos parece perfecto el viernes.", "Friday sounds perfect."],
  ] as const) {
    task.draftLanguage = language;
    const tail = `\n-- \r\nEstudio Nube\r\n> ${wrong}`;
    const before = sink.length;
    for (const body of [wrong, "Qzx qzx qzx.", `${good} ${wrong}`]) {
      await save(`${greeting}\n\n${body}\n\n${closing}${tail}`);
      await save(`${greeting} ${body} ${closing}`);
    }
    await save(`${greeting}\n> ${good}\n${closing}`);
    expect(sink).toHaveLength(before);
    for (const body of language === "English"
      ? [good, "Yes.", "Perfect!", "Agreed."]
      : [good, "Sí.", "Perfecto.", "De acuerdo."]) {
      const draft = `${greeting}\n\n${body}\n> ${wrong}\n\n${closing}${tail}`;
      await save(draft);
      expect(sink.at(-1)).toBe(draft);
      await save(body);
      expect(sink.at(-1)).toBe(body);
    }
    expect(sink).toHaveLength(before + 8);
  }
  task.draftLanguage = "English";
  expect(replyLanguage("Отпиши им. Входящее: Me me me, me me me, me me me.")).toBeNull();
  expect(replyLanguage("Отпиши им. Входящее: Me parece muy bien, gracias.")).toBe("Spanish");
  expect(draftProblem("Thanks!", "English")).toBeNull();
  expect(draftProblem("Gracias.", "Spanish")).toBeNull();
  await save(mixed);
  await save(mixed.replace("viernes.", "viernes"));
  await save(rejected.draft);
  expect(sink).toHaveLength(16);
  await save(fixed);
  expect(sink.at(-1)).toBe(fixed);
  expect(sink).not.toContain(mixed);
  // Run the same review sample through both language checks.
  const short = {
    English: [
      "See you then.",
      "Count me in.",
      "See you Friday.",
      "Looking forward to it.",
      "See you soon.",
      "See you at ten.",
      "Deal.",
      "Friday suits us.",
      "Absolutely.",
      "Sounds great.",
      "Noted.",
      "See you tomorrow.",
    ],
    Spanish: [
      "Me apunto.",
      "Me parece bien.",
      "Me viene bien.",
      "Allí estaremos.",
      "Estupendo.",
      "Genial.",
      "Nos vemos.",
      "Cuenta conmigo.",
      "Hasta pronto.",
      "Confirmo asistencia.",
      "Claro.",
      "Sin problema.",
    ],
  };
  for (const language of ["English", "Spanish"] as const) {
    task.draftLanguage = language;
    const english = language === "English";
    const wrap = (body: string) =>
      `${english ? "Hello," : "Hola,"}\n\n${body}\n\n${english ? "Best regards" : "Un saludo"}\n-- \r\nStudio Azul\r\n> ${english ? "Nos parece perfecto el viernes" : "Friday sounds perfect"}`;
    const before = sink.length;
    for (const body of [
      ...short[english ? "Spanish" : "English"],
      "Me.",
      "Me qzx.",
      "ME me me.",
      ...(english
        ? ["Me viene fenomenal.", "Me gusta.", "Me encaja."]
        : ["Me too.", "Let me know."]),
    ]) {
      await save(wrap(body));
    }
    expect(sink).toHaveLength(before);
    for (const body of short[language]) await save(wrap(body));
    expect(sink.slice(before)).toEqual(short[language].map(wrap));
  }
  task.draftLanguage = "English";
  const accepted = sink.length;
  await save("Hello,\nMe viene fenomenal.\nBest regards");
  expect(sink).toHaveLength(accepted);
  expect(draftProblem("Hello, Yes!", "English")).toBeNull();
  expect(draftProblem("Hola, Sí!", "Spanish")).toBeNull();
  // Neither the greeting nor the recipient's name may vote for the body.
  const mixedGreetings = [
    "Hello Maria, me viene bien.",
    "Hi John, sin prisa.",
    "Good morning Peter, ya voy.",
    "Hello Anna, me apunto.",
    "Hello David, lo miro.",
    "Good afternoon James, te llamo.",
    "Hola María, all set.",
    "Buenos días Pedro, no rush.",
    "Buenas tardes Carmen, I agree.",
    "Hola Juan, call me.",
    "Buenos días Luis, done.",
    "Buenas tardes Ana, please do.",
  ];
  for (const language of ["English", "Spanish"] as const) {
    task.draftLanguage = language;
    const before = sink.length;
    for (const draft of mixedGreetings) await save(draft);
    expect(sink).toHaveLength(before);
    const english = language === "English";
    const good = english ? "Friday sounds perfect." : "Nos parece perfecto el viernes.";
    const wrong = english ? "Nos parece perfecto el viernes." : "Friday sounds perfect.";
    const greetings = english
      ? [
          "Hello María,",
          "Hi Anne-Marie:",
          "Good morning, José Luis,",
          "Good evening O’Neil!",
          "Dear sam,",
          "Hello María del Mar,",
        ]
      : [
          "Hola Peter,",
          "Buenos días Anne-Marie:",
          "Buenas tardes, José Luis,",
          "Buenas noches O’Neil!",
          "Estimado sam,",
          "Hola María del Mar,",
        ];
    for (const greeting of greetings) {
      await save(`${greeting} ${wrong}`);
      await save(`${greeting}\n${wrong}`);
      task.draftLanguage = english ? "Spanish" : "English";
      await save(`${greeting} ${wrong}`);
      task.draftLanguage = language;
    }
    expect(sink).toHaveLength(before);
    for (const greeting of greetings) await save(`${greeting} ${good}`);
    expect(sink.slice(before)).toEqual(greetings.map((greeting) => `${greeting} ${good}`));
  }
  task.draftLanguage = "English";
  await deliver(rejected.draft, 1);
  expect(task.result).toBeNull();
  expect(sends).toHaveLength(1);
  expect(JSON.stringify(sends)).toContain("English");
  await deliver(mixed, 2);
  expect(task.state as string).toBe("failed");
  expect(JSON.stringify(task.result)).not.toContain("Nos parece perfecto");
  expect(sends).toHaveLength(1);
  task.state = "running";
  task.revision++;
  await deliver(fixed, 3);
  expect(task.state as string).toBe("done");
  expect(sends).toHaveLength(1);
  rt.dispose();
});

test("the full sentence outweighs shared words and accents in names", async () => {
  const { draftProblem } = await import("./language.ts");
  for (const [language, samples] of [
    [
      "Spanish",
      [
        "Has llegado tarde.",
        "Has acertado.",
        "Me interesa.",
        "Me parece estupendo.",
        "Allí nos veremos.",
        "Te espero.",
      ],
    ],
    [
      "English",
      [
        "Meet outside Café Central.",
        "Same café as last time.",
        "Understood.",
        "Friday is fine.",
        "That sounds good.",
        "See you on Monday.",
      ],
    ],
  ] as const) {
    for (const body of samples) {
      expect(draftProblem(body, language)).toBeNull();
      expect(draftProblem(body, language === "English" ? "Spanish" : "English")).toBeTruthy();
    }
    for (const ambiguous of ["Has.", "Me.", "Café.", "Has qzx.", "Qzx café qzx."])
      expect(draftProblem(ambiguous, language)).toBeTruthy();
  }
});
