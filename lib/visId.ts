const VIS_ID_SOURCE = "v_[0-9a-f]{12}_[0-9]";

export const VIS_ID = new RegExp(`^${VIS_ID_SOURCE}$`);
export const VIS_ENTRY_MARKER = new RegExp(
  String.raw`^\s*::agents-vis\{id="(${VIS_ID_SOURCE})"\}\s*$`,
);
