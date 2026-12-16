import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import { expandTilde } from "../../../config/paths.js";
import { ParamError, parsePositiveInt } from "../../../query/params.js";
import { getAttachmentWithWait } from "../../../server/attachments.js";
import { note, validateOutPath } from "../dql/run.js";
import { addServerOpts, connect, type ServerDeps, stripEq, withServerErrors } from "./common.js";

/**
 * Attachment endpoints: POST /api/{v5,v4}/attachments/upload (multipart) and
 * GET /api/{v5,v4}/attachments/{id} (raw bytes). v5 is what the public docs
 * use; v4 is what the portal sends. The HTTP API caps uploads at 1 MB by
 * default (raiseable via Ditto support).
 */

interface AttachmentOpts {
  url?: string;
  apiKey?: string;
  token?: string;
  apiVersion?: string;
}

const API_VERSION_HELP = "v5 (default, as documented) or v4 (as the portal sends)";
/** Upper bound for --wait: an hour is far past any blob transfer worth waiting for. */
const MAX_WAIT_SECONDS = 3_600;

export function registerAttachmentCommands(server: Command, deps: ServerDeps = {}): void {
  const attachment = server
    .command("attachment")
    .description("Upload and download ATTACHMENT blobs")
    .addHelpText(
      "after",
      `
Attachments hold binary data referenced from documents via the ATTACHMENT
type. Upload returns an id you store in a document field.

Uploads are limited to 1 MB by the HTTP API by default.
`,
    );

  addServerOpts(
    attachment
      .command("upload")
      .description("Upload a file (POST /api/v5/attachments/upload, multipart)")
      .argument("<file>", "file to upload")
      .option("--api-version <version>", API_VERSION_HELP),
  )
    .addHelpText(
      "after",
      `
Multipart form: one "file" part. Response: {"id": "<attachment-id>", "len": n}

Example:
  dittosh server attachment upload ./photo.png
`,
    )
    .action(
      withServerErrors(async (file: string, opts: AttachmentOpts) => {
        const filePath = path.resolve(expandTilde(file));
        let buf: Buffer;
        try {
          buf = fs.readFileSync(filePath);
        } catch (err) {
          console.error(
            chalk.red(`Cannot read file: ${file} (${(err as NodeJS.ErrnoException).message})`),
          );
          process.exitCode = 2;
          return;
        }
        const conn = connect(opts, deps);
        if (!conn) return;
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(buf)]), path.basename(filePath));
        note(`Uploading ${path.basename(filePath)} (${buf.length.toLocaleString()} bytes)…`);
        const res = await conn.client.uploadAttachment(form, conn.config.apiVersion);
        console.log(JSON.stringify({ id: res.id, len: res.len }, null, 2));
      }),
    );

  addServerOpts(
    attachment
      .command("get")
      .description("Download an attachment (GET /api/v5/attachments/{id})")
      .argument("<id>", "attachment ID")
      .option("-o, --out <path>", "write to a file (default: raw bytes on stdout when piped)")
      .option(
        "--wait <seconds>",
        "retry a 404 with backoff for up to this long (blob still arriving)",
      )
      .option("--api-version <version>", API_VERSION_HELP),
  )
    .addHelpText(
      "after",
      `
A document's attachment token usually reaches Ditto Server before the blob
does. Until the blob lands the server answers 404 "Attachment not found";
--wait retries that 404 with backoff (0.5 s doubling to 5 s) until the blob
arrives or the time is up. An ID that does not exist answers the same 404, so
--wait cannot tell the two apart; it just stops at the deadline (exit 1).

Examples:
  dittosh server attachment get RUGMUxzHDRH1x94uH_QcrkzUhV5-j6oFd1c9eAFMxNZDmQ -o photo.png
  dittosh server attachment get <id> > photo.png        # piped: bytes on stdout
  dittosh server attachment get <id> --wait 30 -o photo.png
`,
    )
    .action(
      withServerErrors(
        async (id: string, opts: AttachmentOpts & { out?: string; wait?: string }) => {
          // -o is a short option — commander keeps "=" in `-o=x` artifacts.
          opts = { ...opts, out: stripEq(opts.out) };
          let waitSeconds: number;
          try {
            waitSeconds = parsePositiveInt(opts.wait, "--wait", 0, { max: MAX_WAIT_SECONDS });
          } catch (err) {
            if (!(err instanceof ParamError)) throw err;
            console.error(chalk.red(err.message));
            process.exitCode = err.exitCode;
            return;
          }
          if (opts.out) {
            const outError = validateOutPath(opts.out);
            if (outError) {
              console.error(chalk.red(outError));
              process.exitCode = 2;
              return;
            }
          } else if (process.stdout.isTTY) {
            console.error(
              chalk.red("Refusing to write binary to the terminal — pass -o <path> or pipe stdout"),
            );
            process.exitCode = 2;
            return;
          }
          const conn = connect(opts, deps);
          if (!conn) return;
          const bytes = await getAttachmentWithWait(conn.client, id, {
            version: conn.config.apiVersion,
            waitMs: waitSeconds * 1000,
            onWaiting: (ms) =>
              note(`Attachment not found yet; retrying for up to ${Math.round(ms / 1000)}s…`),
          });
          if (opts.out) {
            try {
              fs.writeFileSync(path.resolve(expandTilde(opts.out)), bytes);
            } catch (err) {
              console.error(
                chalk.red(`Cannot write ${opts.out}: ${(err as NodeJS.ErrnoException).message}`),
              );
              process.exitCode = 1;
              return;
            }
            console.log(`Wrote ${bytes.length.toLocaleString()} bytes to ${opts.out}`);
          } else {
            process.stdout.write(bytes);
          }
        },
      ),
    );
}
