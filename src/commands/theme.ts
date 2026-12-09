import { Command } from "commander";
import { graphqlRequest } from "../client.js";
import { CliError } from "../errors.js";
import {
  GqlProjectTheme,
  ProjectThemeQueryData,
  UpdateProjectThemeData,
  projectThemeQuery,
  updateProjectThemeMutation,
} from "../operations.js";
import { printDiagnostic, printJson, printLine } from "../output.js";
import { projectOptionDescription, requireProjectId } from "../projectLink.js";

const HEX_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

// Preset keys the design system resolves on every platform; raw CSS stacks
// are also accepted (web-only — native falls back to the system font).
const FONT_PRESETS = [
  "system",
  "serif",
  "rounded",
  "mono",
  "inter",
  "manrope",
  "source-serif",
  "space-grotesk",
  "plex-mono",
];

interface ThemeSetOptions {
  project?: string;
  brand?: string;
  darkAccent?: string;
  radius?: string;
  density?: string;
  font?: string;
  mode?: string;
}

export function registerThemeCommands(program: Command): void {
  const theme = program
    .command("theme")
    .description(
      "The project's design-system contract (repobot.theme.json): brand color, corners, density, font, appearance",
    );

  theme
    .command("get", { isDefault: true })
    .description("Show the project's current theme")
    .option("--project <projectId>", projectOptionDescription)
    .action(async (options: { project?: string }) => {
      const json = program.opts<{ json?: boolean }>().json === true;
      const data = await graphqlRequest<ProjectThemeQueryData>(
        projectThemeQuery,
        {
          input: { projectId: requireProjectId(options.project) },
        },
      );
      if (json) {
        printJson(data.projectTheme);
        return;
      }
      printTheme(data.projectTheme.theme);
      if (!data.projectTheme.available) {
        printDiagnostic(
          "This project has no repobot.theme.json yet — these are the platform defaults; `spaceboy theme set` creates the file.",
        );
      }
    });

  theme
    .command("set")
    .description(
      "Update theme values; the change is committed to the project repository as repobot.theme.json",
    )
    .option("--project <projectId>", projectOptionDescription)
    .option("--brand <hex>", "Brand accent for light surfaces (e.g. #7c3aed)")
    .option(
      "--dark-accent <hex>",
      "Brand accent for dark surfaces (derived when unset)",
    )
    .option("--radius <preset>", "Corners: sharp, soft, or round")
    .option("--density <preset>", "Spacing: compact, comfortable, or spacious")
    .option(
      "--font <preset>",
      `Font preset (${FONT_PRESETS.join(", ")}) or a raw CSS font stack`,
    )
    .option("--mode <mode>", "Default appearance: light, dark, or system")
    .action(async (options: ThemeSetOptions) => {
      const json = program.opts<{ json?: boolean }>().json === true;
      const input = buildUpdateInput(options);
      const data = await graphqlRequest<UpdateProjectThemeData>(
        updateProjectThemeMutation,
        {
          input,
        },
      );
      if (json) {
        printJson(data.userDidUpdateProjectTheme);
        return;
      }
      printLine(
        "Theme saved — repobot.theme.json was committed to the project repository.",
      );
      printTheme(data.userDidUpdateProjectTheme);
    });
}

function buildUpdateInput(options: ThemeSetOptions): Record<string, unknown> {
  const input: Record<string, unknown> = { projectId: requireProjectId(options.project) };
  if (options.brand !== undefined) {
    if (!HEX_PATTERN.test(options.brand)) {
      throw new CliError(
        `--brand must be a hex color like #7c3aed (got "${options.brand}").`,
      );
    }
    input.brandPrimary = options.brand;
  }
  if (options.darkAccent !== undefined) {
    if (!HEX_PATTERN.test(options.darkAccent)) {
      throw new CliError(
        `--dark-accent must be a hex color like #c4b5fd (got "${options.darkAccent}").`,
      );
    }
    input.brandPrimaryDark = options.darkAccent;
  }
  if (options.radius !== undefined) {
    input.radius = enumValue("--radius", options.radius, [
      "sharp",
      "soft",
      "round",
    ]);
  }
  if (options.density !== undefined) {
    input.density = enumValue("--density", options.density, [
      "compact",
      "comfortable",
      "spacious",
    ]);
  }
  if (options.font !== undefined) {
    if (!FONT_PRESETS.includes(options.font) && !options.font.includes(",")) {
      printDiagnostic(
        `"${options.font}" is not a known preset (${FONT_PRESETS.join(", ")}); it will be used as a raw CSS font stack on web and fall back to the system font natively.`,
      );
    }
    input.fontFamily = options.font;
  }
  if (options.mode !== undefined) {
    input.mode = enumValue("--mode", options.mode, ["light", "dark", "system"]);
  }
  if (Object.keys(input).length === 1) {
    throw new CliError(
      "Nothing to set. Pass at least one of --brand, --dark-accent, --radius, --density, --font, --mode.",
    );
  }
  return input;
}

function enumValue(flag: string, value: string, allowed: string[]): string {
  const normalized = value.toLowerCase();
  if (!allowed.includes(normalized)) {
    throw new CliError(
      `Unknown ${flag} value "${value}". Use one of: ${allowed.join(", ")}.`,
    );
  }
  return normalized.toUpperCase();
}

function printTheme(theme: GqlProjectTheme): void {
  printLine(`Brand color:     ${theme.brandPrimary}`);
  printLine(`Dark accent:     ${theme.brandPrimaryDark ?? "(derived)"}`);
  printLine(`Corners:         ${theme.radius.toLowerCase()}`);
  printLine(`Density:         ${theme.density.toLowerCase()}`);
  printLine(`Font:            ${theme.fontFamily}`);
  printLine(`Appearance:      ${theme.mode.toLowerCase()}`);
}
