import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createAutosave } from "./botAutosave.ts";

interface Form {
  readonly name: string;
  readonly color: string;
}

const start: Form = { name: "Memo", color: "blue" };

const setup = (write: (value: Form) => Promise<void>) => {
  const saves: Form[] = [];
  const autosave = createAutosave<Form>(start, async (value) => {
    saves.push(value);
    await write(value);
  });
  const change = (value: Form | null, delayMs: number) => {
    autosave.update(value, async (next) => {
      saves.push(next);
      await write(next);
    });
    autosave.schedule(delayMs);
  };
  return { autosave, saves, change };
};

describe("bot settings autosave", () => {
  it("can save the original name after another device renamed an incomplete form", async () => {
    const saved: Form[] = [];
    const write = async (value: Form) => {
      saved.push(value);
    };
    const autosave = createAutosave(start, write, start);
    autosave.update(null, write, start);
    const renamed = { ...start, name: "Nova" };
    autosave.update(null, write, renamed);
    await autosave.flush();
    expect(saved).toEqual([]);
    autosave.update(start, write, renamed);
    await autosave.flush();
    await autosave.flush();
    expect(saved).toEqual([start]);
  });

  it("stopping waits for a save already sent, and sends nothing more", async () => {
    vi.useFakeTimers();
    let finish = () => {};
    const { autosave, saves, change } = setup(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    change({ ...start, name: "Sent" }, 0);
    expect(autosave.isSaving()).toBe(false);
    await vi.runAllTimersAsync();
    expect(autosave.isSaving()).toBe(true);
    expect(saves).toHaveLength(1);
    change({ ...start, name: "Queued" }, 0);
    let stopped = false;
    const stopping = autosave.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(autosave.isSaving()).toBe(false);
    await vi.runAllTimersAsync();
    expect(saves.map((form) => form.name)).toEqual(["Sent"]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends nothing for an unchanged form and one save for a burst of typing", async () => {
    vi.useFakeTimers();
    const { saves, change } = setup(async () => {});
    change(start, 0);
    await vi.runAllTimersAsync();
    expect(saves).toEqual([]);

    change({ ...start, name: "M" }, 800);
    change({ ...start, name: "Me" }, 800);
    change({ ...start, name: "Memo bot" }, 800);
    await vi.advanceTimersByTimeAsync(799);
    expect(saves).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saves).toEqual([{ ...start, name: "Memo bot" }]);

    // Typing back to the saved value sends nothing again.
    change({ ...start, name: "Memo" }, 800);
    change({ ...start, name: "Memo bot" }, 800);
    await vi.runAllTimersAsync();
    expect(saves).toHaveLength(1);
  });

  it("skips an invalid form and saves a change made during a save after it", async () => {
    vi.useFakeTimers();
    let finish = () => {};
    const { saves, change } = setup(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    change(null, 0);
    await vi.runAllTimersAsync();
    expect(saves).toEqual([]);

    change({ ...start, color: "red" }, 0);
    await vi.runAllTimersAsync();
    change({ ...start, color: "green" }, 0);
    await vi.runAllTimersAsync();
    expect(saves).toEqual([{ ...start, color: "red" }]);
    finish();
    await vi.runAllTimersAsync();
    expect(saves).toEqual([
      { ...start, color: "red" },
      { ...start, color: "green" },
    ]);
  });

  it("retries a failed save with the next change and saves nothing once stopped", async () => {
    vi.useFakeTimers();
    let fail = true;
    const { autosave, saves, change } = setup(async () => {
      if (fail) throw new Error("Wait until the bot is idle.");
    });
    change({ ...start, color: "red" }, 0);
    await vi.runAllTimersAsync();
    expect(autosave.isSaving()).toBe(false);
    fail = false;
    change({ ...start, color: "red", name: "Memo" }, 0);
    await vi.runAllTimersAsync();
    expect(saves).toHaveLength(2);

    change({ ...start, name: "Removed" }, 800);
    autosave.stop();
    await autosave.flush();
    await vi.runAllTimersAsync();
    expect(saves).toHaveLength(2);
  });

  it("saves a pending change at once when the form closes", async () => {
    vi.useFakeTimers();
    const { autosave, saves, change } = setup(async () => {});
    change({ ...start, name: "Closing" }, 800);
    await autosave.flush();
    expect(saves).toEqual([{ ...start, name: "Closing" }]);
  });

  it("tries a failed save again when the form closes", async () => {
    vi.useFakeTimers();
    let offline = true;
    const { autosave, saves, change } = setup(() =>
      offline ? Promise.reject(new Error("offline")) : Promise.resolve(),
    );
    const edited = { ...start, name: "Edited" };
    change(edited, 0);
    await vi.runAllTimersAsync();
    offline = false;
    await autosave.flush();
    await autosave.flush();
    expect(saves).toEqual([edited, edited]);
  });

  it("saving waits for the save already sent, sends newer edits and tells whether they went through", async () => {
    let refuse = false;
    let finish = () => {};
    const { autosave, saves, change } = setup(() =>
      refuse ? Promise.reject(new Error("refused")) : new Promise((resolve) => (finish = resolve)),
    );
    expect(await autosave.save()).toBe(true);
    expect(saves).toEqual([]);
    const first = { ...start, name: "First" };
    const second = { ...start, name: "Second" };
    change(first, 0);
    await vi.waitFor(() => expect(saves).toEqual([first]));
    refuse = true;
    change(second, 800);
    const saving = autosave.save();
    finish();
    expect(await saving).toBe(false);
    expect(saves).toEqual([first, second]);
  });
});
