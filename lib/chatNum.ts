// Chat entry ids, with no Node imports so the page can use them too.

export const chatId = (n: number): string => `c_${String(n).padStart(6, "0")}`;
export const chatNum = (id: string | null | undefined): number => {
  if (!id) return 0;
  const m = /^c_(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
};
