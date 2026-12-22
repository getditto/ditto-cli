import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { afterAll, describe, expect, it } from "vitest";
import { scrubEnvForSdk } from "../../src/ditto/sanitize-env.js";

scrubEnvForSdk();
const sdk = await import("@dittolive/ditto");
const supportsInspection = "inspectDQLQuery" in sdk && typeof sdk.inspectDQLQuery === "function";
const statement = "EVICT FROM orders WHERE status = :status";
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dittosh-inspect-"));
const dataDir = path.join(tempDir, "store");

afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function inspect(statement: string, ...args: string[]) {
  return execa(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli/index.ts",
      "--no-update-check",
      "dql",
      "inspect",
      statement,
      ...args,
    ],
    {
      reject: false,
      stripFinalNewline: false,
      extendEnv: false,
      env: {
        FORCE_COLOR: "0",
        DITTOSH_CONFIG_DIR: path.join(tempDir, "config"),
        DITTOSH_DATA_DIR: dataDir,
      },
    },
  );
}

describe("dittosh dql inspect", () => {
  it.skipIf(!supportsInspection)("prints the exact EVICT expansion without a store", async () => {
    const result = await inspect(statement, "--param", "status=closed");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("EVICT FROM orders WHERE status = 'closed'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("reports a missing :status binding without a store", async () => {
    const result = await inspect(statement);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Parameter status was not provided");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "reports a syntax error for malformed DQL without a store",
    async () => {
      const result = await inspect("SELECT * FORM orders WHERE id = :id", "--param", "id=order-1");

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("DQL parser error: Unexpected token FORM");
      expect(result.stderr).toContain("expected FROM");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "expands both occurrences of a repeated named placeholder without a store",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = :id OR parentId = :id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = 'order-1' OR parentId = 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("expands named placeholders that share a prefix", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = :id OR parentId = :id2",
      "--param",
      "id=order-1",
      "--param",
      "id2=parent-2",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "SELECT * FROM orders WHERE id = 'order-1' OR parentId = 'parent-2'\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands a quoted named placeholder", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = :`order id`",
      "--param",
      "order id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = 'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands a named placeholder with whitespace", async () => {
    const result = await inspect("SELECT * FROM orders WHERE id = : id", "--param", "id=order-1");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = 'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "preserves a block comment inside a named placeholder",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("SELECT * FROM orders WHERE id = /* keep */ 'order-1'\n");
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("preserves :id inside a block comment", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = : /* keep :id */ id",
      "--param",
      "id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = /* keep :id */ 'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("preserves :id inside a nested block comment", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ id",
      "--param",
      "id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ 'order-1'\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "preserves a line comment and LF inside a named placeholder",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep\n'order-1'\n");
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("preserves :id inside a line comment with LF", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = : -- keep :id\nid",
      "--param",
      "id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep :id\n'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "preserves a line comment and CRLF inside a named placeholder",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep\r\n'order-1'\n");
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("preserves :id inside a line comment with CRLF", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = : -- keep :id\r\nid",
      "--param",
      "id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep :id\r\n'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "preserves a line comment and bare CR inside a named placeholder",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep\r'order-1'\n");
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("preserves :id inside a line comment with bare CR", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = : -- keep :id\rid",
      "--param",
      "id=order-1",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = -- keep :id\r'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "preserves a block comment followed by a line comment and LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep block */ -- keep line\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep block */ -- keep line\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a block comment followed by a line comment with LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a nested block comment followed by a line comment with LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a nested block comment followed by a line comment with CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\r\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a nested block comment followed by a line comment with bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\r'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with LF after the line comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\n" +
          "/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\n" +
          "/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with CRLF after the line comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\r\n" +
          "/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\r\n" +
          "/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with bare CR after the line comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */ -- keep :id\r" +
          "/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */ -- keep :id\r" +
          "/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves nested and plain block comments before a line comment with LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves nested and plain block comments before a line comment with CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\r\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves nested and plain block comments before a line comment with bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* outer /* keep :id */ outer */" +
          " /* keep :id */ -- keep :id\r'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves plain and nested block comments before a line comment with LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves plain and nested block comments before a line comment with CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\r\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves plain and nested block comments before a line comment with bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ /* outer /* keep :id */ outer */" +
          " -- keep :id\r'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with LF before the final nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\n" +
          "/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\n" +
          "/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with CRLF before the final nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\r\n" +
          "/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\r\n" +
          "/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with bare CR before the final nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\r" +
          "/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\r" +
          "/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves a block comment followed by a line comment and CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep block */ -- keep line\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep block */ -- keep line\r\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a block comment followed by a line comment with CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\r\nid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\r\n'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves a block comment followed by a line comment and bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep block */ -- keep line\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep block */ -- keep line\r'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a block comment followed by a line comment with bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : /* keep :id */ -- keep :id\rid",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = /* keep :id */ -- keep :id\r'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves a line comment and LF followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep line\n/* keep block */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep line\n/* keep block */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with LF followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\n/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\n/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with LF followed by a nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\n/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\n/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with CRLF followed by a nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r\n/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r\n/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with bare CR followed by a nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r/* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r/* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments starting with a line comment and LF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\n" +
          "/* keep :id */ /* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\n" +
          "/* keep :id */ /* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments starting with a line comment and CRLF",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r\n" +
          "/* keep :id */ /* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r\n" +
          "/* keep :id */ /* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments starting with a line comment and bare CR",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r" +
          "/* keep :id */ /* outer /* keep :id */ outer */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r" +
          "/* keep :id */ /* outer /* keep :id */ outer */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with LF before the middle nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\n" +
          "/* outer /* keep :id */ outer */ /* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\n" +
          "/* outer /* keep :id */ outer */ /* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with CRLF before the middle nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r\n" +
          "/* outer /* keep :id */ outer */ /* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r\n" +
          "/* outer /* keep :id */ outer */ /* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves three comments with bare CR before the middle nested block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r" +
          "/* outer /* keep :id */ outer */ /* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r" +
          "/* outer /* keep :id */ outer */ /* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves a line comment and CRLF followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep line\r\n/* keep block */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep line\r\n/* keep block */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with CRLF followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r\n/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r\n/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves a line comment and bare CR followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep line\r/* keep block */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep line\r/* keep block */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves :id in a line comment with bare CR followed by a block comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = : -- keep :id\r/* keep :id */ id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE id = -- keep :id\r/* keep :id */ 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "preserves named placeholder text in a literal and comment",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE note = ':id' /* keep :id */ AND id = :id",
        "--param",
        "id=order-1",
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT * FROM orders WHERE note = ':id' /* keep :id */ AND id = 'order-1'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("escapes a string binding without a store", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE name = :name",
      "--param",
      "name=O'Connor",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE name = 'O\\'Connor'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands one positional binding without a store", async () => {
    const result = await inspect("SELECT * FROM orders WHERE id = ?", "--args", '["order-1"]');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("SELECT * FROM orders WHERE id = 'order-1'\n");
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands two positional bindings in source order", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = ? AND parentId = ?",
      "--args",
      '["order-1","parent-2"]',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "SELECT * FROM orders WHERE id = 'order-1' AND parentId = 'parent-2'\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("preserves question marks in a literal and comment", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE note = '?' /* keep ? */ AND id = ?",
      "--args",
      '["order-1"]',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "SELECT * FROM orders WHERE note = '?' /* keep ? */ AND id = 'order-1'\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  describe.skipIf(!supportsInspection)("positional argument count", () => {
    it.each([
      { count: "zero", args: [] },
      { count: "two", args: ["order-1", "order-2"] },
    ])("rejects $count arguments for one placeholder without a store", async ({ args }) => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = ?",
        "--args",
        JSON.stringify(args),
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`expected 1 positional arguments, got ${args.length}`);
      expect(fs.existsSync(dataDir)).toBe(false);
    });
  });

  it.skipIf(!supportsInspection)(
    "rejects mixed placeholders with a positional argument",
    async () => {
      const result = await inspect(
        "SELECT * FROM orders WHERE id = ? AND parentId = :parentId",
        "--args",
        '["order-1"]',
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Parameter parentId was not provided");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("rejects mixed placeholders with a named argument", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = ? AND parentId = :parentId",
      "--param",
      "parentId=parent-2",
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("DQL parser error: Unexpected token ?");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("rejects an unused named binding without a store", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = :id",
      "--param",
      "id=order-1",
      "--param",
      "parentId=parent-2",
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unused named argument parentId");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("reports a missing :id binding without a store", async () => {
    const result = await inspect("SELECT * FROM orders WHERE id = :id");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Parameter id was not provided");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("reports missing id with a wrong named binding", async () => {
    const result = await inspect(
      "SELECT * FROM orders WHERE id = :id",
      "--param",
      "parentId=parent-2",
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Parameter id was not provided");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)(
    "reports missing id with a case-sensitive named binding",
    async () => {
      const result = await inspect("SELECT * FROM orders WHERE id = :id", "--param", "ID=order-1");

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Parameter id was not provided");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(supportsInspection)(
    "reports that the installed SDK lacks query inspection",
    async () => {
      const result = await inspect(statement, "--param", "status=closed");

      expect(result.exitCode).toBe(3);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        "Query inspection requires a Ditto Node.js SDK that exports inspectDQLQuery.",
      );
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)(
    "expands the Cars threshold and colors filter without a store",
    async () => {
      const carsFilter =
        "SELECT _id.id, color, numUpdates FROM cars WHERE _id.id LIKE 'adv-%'" +
        " AND (_id.locationId = :locA OR _id.locationId = :locB)" +
        " AND numUpdates > :threshold AND color IN :colors ORDER BY numUpdates DESC";
      const result = await inspect(
        carsFilter,
        "--args",
        JSON.stringify({
          locA: "loc-A",
          locB: "loc-B",
          threshold: 5,
          colors: ["blue", "green"],
        }),
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "SELECT _id.id, color, numUpdates FROM cars WHERE _id.id LIKE 'adv-%'" +
          " AND (_id.locationId = 'loc-A' OR _id.locationId = 'loc-B')" +
          " AND numUpdates > 5 AND color IN ['blue', 'green'] ORDER BY numUpdates DESC\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    },
  );

  it.skipIf(!supportsInspection)("expands the Cars average filter without a store", async () => {
    const carsFilter =
      "SELECT _id.id, color, numUpdates FROM cars WHERE _id.id LIKE 'adv-%'" +
      " AND numUpdates > :average ORDER BY numUpdates DESC";
    const result = await inspect(carsFilter, "--args", JSON.stringify({ average: 7.6 }));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "SELECT _id.id, color, numUpdates FROM cars WHERE _id.id LIKE 'adv-%'" +
        " AND numUpdates > 7.6 ORDER BY numUpdates DESC\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands the nested Cars INSERT without a store", async () => {
    const carsInsert = "INSERT INTO cars DOCUMENTS (:car) ON ID CONFLICT DO UPDATE";
    const result = await inspect(
      carsInsert,
      "--args",
      JSON.stringify({
        car: {
          _id: {
            id: "550e8400-e29b-41d4-a716-446655440001",
            locationId: "123456",
          },
          color: "blue",
          numUpdates: 0,
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "INSERT INTO cars DOCUMENTS ({'_id': {'id': '550e8400-e29b-41d4-a716-446655440001'," +
        " 'locationId': '123456'}, 'color': 'blue', 'numUpdates': 0}) ON ID CONFLICT DO UPDATE\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!supportsInspection)("expands the Cars COUNTER increment without a store", async () => {
    const carsUpdate =
      "UPDATE cars_with_metadata APPLY numUpdates INCREMENT BY :increment" +
      " WHERE _id.id = :carId AND _id.locationId = :locationId";
    const result = await inspect(
      carsUpdate,
      "--args",
      JSON.stringify({ carId: "crdt-001", locationId: "123456", increment: 1 }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "UPDATE cars_with_metadata APPLY numUpdates INCREMENT BY 1" +
        " WHERE _id.id = 'crdt-001' AND _id.locationId = '123456'\n",
    );
    expect(result.stderr).toBe("");
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  describe.skipIf(!supportsInspection)("Cars EVICT", () => {
    const carsStatement = "EVICT FROM cars WHERE _id.id = :carId AND _id.locationId = :locationId";
    const bindings = {
      carId: "550e8400-e29b-41d4-a716-446655440001",
      locationId: "123456",
    };

    it("prints the exact expansion without a store", async () => {
      const result = await inspect(carsStatement, "--args", JSON.stringify(bindings));

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(
        "EVICT FROM cars WHERE _id.id = '550e8400-e29b-41d4-a716-446655440001' AND _id.locationId = '123456'\n",
      );
      expect(result.stderr).toBe("");
      expect(fs.existsSync(dataDir)).toBe(false);
    });

    it.each([
      { missing: "carId", args: { locationId: bindings.locationId } },
      { missing: "locationId", args: { carId: bindings.carId } },
    ])("reports a missing :$missing binding without a store", async ({ missing, args }) => {
      const result = await inspect(carsStatement, "--args", JSON.stringify(args));

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`Parameter ${missing} was not provided`);
      expect(fs.existsSync(dataDir)).toBe(false);
    });
  });
});
