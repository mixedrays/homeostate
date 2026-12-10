import { expect, it } from "vitest";
import { createTodoStore } from "../todo.store";

it("reports a closed sync server as unreachable", async () => {
  const todos = createTodoStore("ws://127.0.0.1:1");
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(todos.status.get()).toBe("unreachable");
  } finally {
    todos.destroy();
  }
});
