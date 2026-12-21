import { z } from "zod";

export const TEXT_SIZES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;

export type TextSize = (typeof TEXT_SIZES)[number];
export type InterfaceStyle = "light" | "dark";

/** Only the settings that are present are changed. */
export interface AppearanceSettings {
  readonly mode?: InterfaceStyle;
  readonly textSize?: TextSize;
  /** iOS accepts the accessibility sizes only while this switch is on. */
  readonly largerSizes?: boolean;
}

const infoSchema = z.object({
  userInterfaceStyle: z.enum(["light", "dark"]),
  // devicectl reads "Extra Small" but only accepts "extra-small".
  textSize: z
    .string()
    .transform((size) => size.toLowerCase().replaceAll(" ", "-"))
    .pipe(z.enum(TEXT_SIZES)),
  largerAccessibilitySizesEnabled: z.boolean(),
});

/** Null when a value is missing or unknown: it could not be restored, so it must not be changed. */
export function parseAppearance(result: unknown): Required<AppearanceSettings> | null {
  const parsed = infoSchema.safeParse(result);
  if (!parsed.success) return null;
  const { userInterfaceStyle, textSize, largerAccessibilitySizesEnabled } = parsed.data;
  return { mode: userInterfaceStyle, textSize, largerSizes: largerAccessibilitySizesEnabled };
}

export function appearanceArgs(settings: AppearanceSettings): string[] {
  return [
    ...(settings.mode === undefined ? [] : ["--mode", settings.mode]),
    ...(settings.textSize === undefined ? [] : ["--text-size", settings.textSize]),
    ...(settings.largerSizes === undefined ? [] : ["--larger-accessibility-sizes", settings.largerSizes ? "on" : "off"]),
  ];
}
