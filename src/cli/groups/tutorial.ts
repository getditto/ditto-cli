import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import { expandTilde } from "../../config/paths.js";
import { renderTutorial, type TutorialContext } from "../../tutorial/content.js";
import { renderServerTutorial } from "../../tutorial/server-content.js";
import { detectChannel } from "../../update/channel.js";
import { CLI_VERSION, DITTO_SDK_VERSION } from "../version.js";

export const DEFAULT_TUTORIAL_FILE = "dittosh-tutorial.md";

/** `--topic` values: the Markdown each one renders and its default file name. */
export const TUTORIAL_TOPICS = {
  cli: { file: DEFAULT_TUTORIAL_FILE, render: renderTutorial, label: "tutorial" },
  server: {
    file: "dittosh-server-tutorial.md",
    render: renderServerTutorial,
    label: "Ditto Server tutorial",
  },
} as const;

export type TutorialTopic = keyof typeof TUTORIAL_TOPICS;

function isTopic(t: string): t is TutorialTopic {
  return Object.hasOwn(TUTORIAL_TOPICS, t);
}

export interface TutorialDeps {
  detectChannel: () => Pick<ReturnType<typeof detectChannel>, "channel">;
  now: () => Date;
  platform: string;
  /** Launch the interactive DQL lessons (wired in by the CLI entry). */
  startInteractive?: (opts: { dataDir?: string; level?: string; plain?: boolean }) => Promise<void>;
}

export const defaultTutorialDeps: TutorialDeps = {
  detectChannel,
  now: () => new Date(),
  platform: `${process.platform}/${process.arch}`,
};

export function tutorialContext(deps: TutorialDeps): TutorialContext {
  return {
    cliVersion: CLI_VERSION,
    sdkVersion: DITTO_SDK_VERSION,
    channel: deps.detectChannel().channel,
    platform: deps.platform,
    generatedOn: deps.now().toISOString().slice(0, 10),
  };
}

export interface WriteTutorialOptions {
  /** cli (default) or server */
  topic?: string;
  out?: string;
  stdout?: boolean;
  force?: boolean;
}

/** Generate the Markdown tutorial to a file (default) or stdout. Returns the exit code. */
export function writeTutorial(
  opts: WriteTutorialOptions,
  deps: TutorialDeps = defaultTutorialDeps,
): number {
  const topicName = opts.topic ?? "cli";
  if (!isTopic(topicName)) {
    console.error(
      chalk.red(
        `unknown --topic "${topicName}" (choose: ${Object.keys(TUTORIAL_TOPICS).join(", ")})`,
      ),
    );
    return 2;
  }
  const topic = TUTORIAL_TOPICS[topicName];
  if (opts.stdout) {
    if (opts.out) {
      console.error(chalk.red("--stdout and --out can't be used together"));
      return 2;
    }
    process.stdout.write(topic.render(tutorialContext(deps)));
    return 0;
  }
  const markdown = topic.render(tutorialContext(deps));
  const target = path.resolve(expandTilde(opts.out ?? topic.file));
  if (fs.existsSync(target) && !opts.force) {
    console.error(
      chalk.red(`${target} already exists — pass --force to overwrite, or --out <file>`),
    );
    return 2;
  }
  try {
    fs.writeFileSync(target, markdown, "utf8");
  } catch (err) {
    console.error(chalk.red(`Cannot write ${target}: ${(err as NodeJS.ErrnoException).message}`));
    return 1;
  }
  console.error(`Wrote the ${topic.label} to ${target}`);
  if (topicName === "server") {
    console.error(
      chalk.dim("Open it in a Markdown viewer and follow along in a terminal. It needs your"),
    );
    console.error(chalk.dim("Ditto app's URL and an API key; practice against a development app."));
  } else {
    console.error(
      chalk.dim("Open it in a Markdown viewer and follow along in a terminal. Prefer learning DQL"),
    );
    console.error(chalk.dim("step by step? Run: dittosh tutorial --interactive"));
  }
  return 0;
}

export function registerTutorialCommand(
  program: Command,
  deps: TutorialDeps = defaultTutorialDeps,
): void {
  program
    .command("tutorial")
    .description(
      "Generate a hands-on Markdown tutorial for this install (--topic server: Ditto Server over HTTP), or learn DQL interactively (--interactive)",
    )
    .addHelpText(
      "after",
      `
Examples:
  dittosh tutorial                    # ./${DEFAULT_TUTORIAL_FILE}: the whole CLI, local store first
  dittosh tutorial --topic server     # ./${TUTORIAL_TOPICS.server.file}: dittosh server end to end
  dittosh tutorial --topic server --stdout | less
  dittosh tutorial --interactive      # guided DQL lessons in the terminal
`,
    )
    .option(
      "--topic <topic>",
      `which Markdown tutorial: cli (everything, default) or server (dittosh server, Ditto Server over HTTP; writes ./${TUTORIAL_TOPICS.server.file})`,
    )
    .option(
      "-o, --out <file>",
      `write the tutorial here (default: ./${DEFAULT_TUTORIAL_FILE}, or ./${TUTORIAL_TOPICS.server.file} with --topic server)`,
    )
    .option("--stdout", "print the Markdown to stdout instead of writing a file", false)
    .option("--force", "overwrite an existing file", false)
    .option("-i, --interactive", "learn DQL with guided lessons in an interactive shell", false)
    .option("--level <level>", "with --interactive: start at beginner, intermediate, or advanced")
    .option(
      "--plain",
      "with --interactive: a simple line-by-line shell instead of the full-screen view",
    )
    .option(
      "-d, --data-dir <path>",
      "with --interactive: practice store (default: a separate store in the config dir)",
    )
    .action(
      async (
        opts: WriteTutorialOptions & {
          interactive: boolean;
          dataDir?: string;
          level?: string;
          plain?: boolean;
        },
      ) => {
        if (opts.interactive) {
          if (opts.topic !== undefined) {
            console.error(
              chalk.red(
                "--topic picks a Markdown tutorial; the interactive lessons cover DQL only",
              ),
            );
            process.exitCode = 2;
            return;
          }
          if (!deps.startInteractive) {
            console.error(chalk.red("interactive lessons are unavailable in this build"));
            process.exitCode = 1;
            return;
          }
          await deps.startInteractive({
            dataDir: opts.dataDir,
            level: opts.level,
            plain: opts.plain,
          });
          return;
        }
        if (opts.level || opts.dataDir || opts.plain) {
          console.error(
            chalk.red("--level, --data-dir, and --plain only apply with --interactive"),
          );
          process.exitCode = 2;
          return;
        }
        const code = writeTutorial(opts, deps);
        if (code !== 0) process.exitCode = code;
      },
    );
}
