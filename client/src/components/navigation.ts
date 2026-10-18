import { Bot, ListTodo, PanelsTopLeft, Plug } from "lucide-react";

export const navigation = [
  {
    href: "/",
    label: "Overview",
    description: "Follow the work. Keep the handoffs moving.",
    icon: PanelsTopLeft,
  },
  {
    href: "/tasks",
    label: "Tasks",
    description: "Every task, from first request to verified evidence.",
    icon: ListTodo,
  },
  {
    href: "/agents",
    label: "Agents",
    description: "The roles and settings used by your Factory.",
    icon: Bot,
  },
  {
    href: "/connections",
    label: "Connections",
    description: "The services behind your workflow.",
    icon: Plug,
  },
] as const;

export const NOTION_TASKS_URL = "https://www.notion.so/00000000000000000000000000000000";

export function pageFor(pathname: string) {
  return navigation.find((item) => item.href === pathname) ?? navigation[0];
}
