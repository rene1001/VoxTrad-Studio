import assert from "node:assert/strict";
import test from "node:test";
import { isValidGaMeasurementId } from "./analytics.ts";

test("isValidGaMeasurementId accepts valid GA4 IDs and rejects placeholders", () => {
  assert.equal(isValidGaMeasurementId("G-AB12CD34EF"), true);
  assert.equal(isValidGaMeasurementId("g-12345678"), true);
  assert.equal(isValidGaMeasurementId(""), false);
  assert.equal(isValidGaMeasurementId("UA-12345-1"), false);
  assert.equal(isValidGaMeasurementId("MY_GA_ID"), false);
  assert.equal(isValidGaMeasurementId(undefined), false);
});
