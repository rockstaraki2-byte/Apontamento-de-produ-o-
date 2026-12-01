import type { NestTask } from "../types";

export interface NestTaskGroup {
  key: string;
  name: string;
  tasks: NestTask[];
}

// Older records do not have a group ID. Their createdAt values are generated
// together when a nesting is imported or added, so a short time window keeps
// those historical groups intact while separating later runs with the same name.
const LEGACY_GROUP_WINDOW_MS = 5_000;

export function getNestTaskGroupKeyMap(
  tasks: readonly NestTask[],
): Map<number, string> {
  const keysByTaskId = new Map<number, string>();
  const legacyByName = new Map<string, NestTask[]>();

  for (const task of tasks) {
    if (task.nestGroupId) {
      keysByTaskId.set(task.id, `group:${task.nestGroupId}`);
      continue;
    }

    const normalizedName = String(task.nestName || "").trim().toLocaleLowerCase("pt-BR");
    const legacyGroup = legacyByName.get(normalizedName) || [];
    legacyGroup.push(task);
    legacyByName.set(normalizedName, legacyGroup);
  }

  for (const [normalizedName, legacyTasks] of legacyByName) {
    const orderedTasks = [...legacyTasks].sort(
      (a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || a.id - b.id,
    );
    let groupStartAt = 0;
    let groupKey = "";

    for (const task of orderedTasks) {
      const createdAt = Number(task.createdAt) || 0;
      if (createdAt <= 0) {
        keysByTaskId.set(task.id, `legacy:${normalizedName}:task:${task.id}`);
        continue;
      }

      if (!groupKey || createdAt - groupStartAt > LEGACY_GROUP_WINDOW_MS) {
        groupStartAt = createdAt;
        groupKey = `legacy:${normalizedName}:${groupStartAt}`;
      }
      keysByTaskId.set(task.id, groupKey);
    }
  }

  return keysByTaskId;
}

export function groupNestTasks(
  tasks: readonly NestTask[],
  keysByTaskId: ReadonlyMap<number, string> = getNestTaskGroupKeyMap(tasks),
): NestTaskGroup[] {
  const groups = new Map<string, NestTaskGroup>();
  for (const task of tasks) {
    const key = keysByTaskId.get(task.id) || `task:${task.id}`;
    const group = groups.get(key);
    if (group) {
      group.tasks.push(task);
    } else {
      groups.set(key, { key, name: task.nestName || "Peças Avulsas", tasks: [task] });
    }
  }
  return Array.from(groups.values());
}
