import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FULL_CHECK_INTERVAL_MS, LibraryMaintenance } from "../src/main/library-maintenance";

const hour = 60 * 60_000;
const week = 7 * 24 * hour;
const now = 1_800_000_000_000;

beforeEach(() => { vi.useFakeTimers({ now }); });
afterEach(() => { vi.useRealTimers(); });

function pendingCheck() {
  let finish!: () => void;
  let fail!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = () => reject(new Error("check failed"));
  });
  return { check: vi.fn(() => pending), finish, fail };
}

it("uses the previous check deadline, never overlaps checks and renews only on completion", async () => {
  expect(FULL_CHECK_INTERVAL_MS).toBe(week);
  const { check, finish } = pendingCheck();
  const last = now - week + hour + 50;
  const maintenance = new LibraryMaintenance(last, check, vi.fn());
  await vi.advanceTimersByTimeAsync(hour + 49);
  expect(check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(check).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(week);
  expect(check).toHaveBeenCalledTimes(1);
  expect(maintenance.lastFullCheckAt).toBe(last);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(maintenance.lastFullCheckAt).toBe(Date.now());
  await vi.advanceTimersByTimeAsync(week - 1);
  expect(check).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(check).toHaveBeenCalledTimes(2);
  await maintenance.stop();
});

it("recognizes a missed deadline within an hour after sleep", async () => {
  const check = vi.fn(async () => undefined);
  const maintenance = new LibraryMaintenance(now, check, vi.fn());
  vi.setSystemTime(now + week);
  await vi.advanceTimersByTimeAsync(hour);
  expect(check).toHaveBeenCalledTimes(1);
  expect(maintenance.lastFullCheckAt).toBe(Date.now());
  await maintenance.stop();
});

it("does not let a clock rollback postpone the deadline", async () => {
  const check = vi.fn(async () => undefined);
  const maintenance = new LibraryMaintenance(now - week + 2 * hour, check, vi.fn());
  vi.setSystemTime(now - hour);
  await vi.advanceTimersByTimeAsync(2 * hour);
  expect(check).toHaveBeenCalledTimes(1);
  await maintenance.stop();
});

it.each([0, now + 1, now - week])("checks immediately for timestamp %d and fails closed once", async last => {
  const check = vi.fn(async () => { throw new Error("check failed"); });
  const failure = vi.fn();
  const maintenance = new LibraryMaintenance(last, check, failure);
  await vi.advanceTimersByTimeAsync(0);
  expect(maintenance.lastFullCheckAt).toBe(0);
  expect(failure).toHaveBeenCalledExactlyOnceWith();
  await vi.advanceTimersByTimeAsync(week);
  expect(check).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await maintenance.stop();
});

it("stops before a due timer can admit work", async () => {
  const check = vi.fn(async () => undefined);
  const maintenance = new LibraryMaintenance(now - week, check, vi.fn());
  const stopped = maintenance.stop();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(week);
  expect(check).not.toHaveBeenCalled();
  await stopped;
});

it.each(["success", "failure"])("drains a pending %s on repeated stop without calling back or restarting", async result => {
  const { check, finish, fail } = pendingCheck();
  const failure = vi.fn();
  const maintenance = new LibraryMaintenance(now - week, check, failure);
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledTimes(1);
  const stopped = maintenance.stop();
  expect(maintenance.stop()).toBe(stopped);
  const drained = vi.fn();
  void stopped.then(drained);
  await vi.advanceTimersByTimeAsync(hour);
  expect(drained).not.toHaveBeenCalled();
  if (result === "failure") fail();
  else finish();
  await stopped;
  expect(maintenance.lastFullCheckAt).toBe(result === "failure" ? 0 : Date.now());
  expect(failure).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
