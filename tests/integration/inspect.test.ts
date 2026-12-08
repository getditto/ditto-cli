import { expect, it, vi } from "vitest";
import { scrubEnvForSdk } from "../../src/ditto/sanitize-env.js";
import { DittoSession, inspectQuery } from "../../src/ditto/session.js";

scrubEnvForSdk();
const sdk = await import("@dittolive/ditto");
const supportsInspection = "inspectDQLQuery" in sdk && typeof sdk.inspectDQLQuery === "function";

it.skipIf(!supportsInspection)(
  "snapshots nested Cars INSERT arguments without a store",
  async () => {
    const original = {
      car: {
        _id: {
          id: "550e8400-e29b-41d4-a716-446655440001",
          locationId: "123456",
        },
        color: "blue",
        numUpdates: 0,
      },
    };
    const args = structuredClone(original);
    const open = vi.spyOn(DittoSession, "open");

    try {
      const inspection = await inspectQuery(
        "INSERT INTO cars DOCUMENTS (:car) ON ID CONFLICT DO UPDATE",
        args,
      );

      args.car._id.locationId = "654321";

      expect(sdk.CBOR.decode(inspection.queryArgumentsCBORData)).toStrictEqual(original);
      expect(inspection.expandedQuery).toBe(
        "INSERT INTO cars DOCUMENTS ({'_id': {'id': '550e8400-e29b-41d4-a716-446655440001'," +
          " 'locationId': '123456'}, 'color': 'blue', 'numUpdates': 0}) ON ID CONFLICT DO UPDATE",
      );
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  },
);
