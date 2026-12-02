// L19: the task ref of a wake key ("wake:t_xxxxxx:rev…"), in one place. Pure and
// free of Node imports: the page bundle uses it (lib/reply.ts).

export const wakeRefOf = (key: string | null | undefined): string | undefined =>
  /^wake:(t_[a-z0-9]{6}):/.exec(key ?? "")?.[1];
