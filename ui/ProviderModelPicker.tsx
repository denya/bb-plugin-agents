import { experimental_ProviderModelPicker as BbModelPicker } from "@get-bb/plugin-sdk/app";
import type { ComponentProps } from "react";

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
