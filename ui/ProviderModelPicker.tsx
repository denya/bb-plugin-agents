import { experimental_ProviderModelPicker as BbModelPicker } from "@get-bb/plugin-sdk/app";
import type { ComponentProps } from "react";

/** "claude-<name>-5-5" → "<Name> 5.5"; "gpt-<n>-<name>" → "<Name> <n>". */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  if (m?.[1]) return `${m[1][0]?.toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  const g = /^gpt-([\d.]+)-([a-z]+)/.exec(id);
  if (g?.[2]) return `${g[2][0]?.toUpperCase()}${g[2].slice(1)} ${g[1]}`;
  return id;
}

export function ProviderModelPicker({
  value,
  onChange,
  ...props
}: ComponentProps<typeof BbModelPicker>) {
  return (
    <BbModelPicker
      {...props}
      value={value}
      onChange={(next) => {
        // BB also emits catalog and service tier updates; Agents only stores these three fields.
        if (
          next.providerId !== value.providerId ||
          next.model !== value.model ||
          next.reasoningLevel !== value.reasoningLevel
        )
          onChange(next);
      }}
    />
  );
}
