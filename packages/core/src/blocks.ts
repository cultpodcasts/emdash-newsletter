/** The little the admin pages share. */
export type Block = Record<string, unknown>;

export const record = (value: unknown) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

export const banner = (title: string, description: string, variant: "default" | "alert" | "error" = "alert"): Block => ({
  type: "banner",
  title,
  description,
  variant,
});
