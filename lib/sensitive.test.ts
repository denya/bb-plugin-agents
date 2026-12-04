import { expect, test } from "bun:test";
import { refusedKind, sensitiveKind } from "./sensitive.ts";

test("sensitive patterns; links, UUIDs and long file names are fine", () => {
  for (const bad of [
    "IBAN ES9121000418450200051332",
    "карта 4111 1111 1111 1111",
    "4111111111111111",
    "NIE X1234567L",
    "паспорт AB1234567",
    "пароль: hunter2",
    "sk-abcdefghijklmnopqrstuvwxyz0123",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    "key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
  ]) {
    expect(sensitiveKind(bad), bad).not.toBeNull();
    // Each of these is a secret or a number: refused, not only kept local.
    expect(refusedKind(bad), bad).not.toBeNull();
  }
  for (const ok of [
    "id 123e4567-e89b-12d3-a456-426614174000",
    "см. https://www.notion.so/Clients-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z?pvs=4",
    "файл weekly-report-for-the-accountant-november-2026-final.md",
    "Показывать таблицу «было → станет» перед правками в бюджете.",
  ]) {
    expect(sensitiveKind(ok), ok).toBeNull();
    expect(refusedKind(ok), ok).toBeNull();
  }
});
