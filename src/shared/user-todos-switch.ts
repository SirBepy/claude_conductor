// The one switch for Joe's own todos (the "things you owe" list). Hidden for now
// (2026-12-08): no panel, tile or dashboard card, and the daemon offers chats no
// `write_user_todo` tool and no [your-todos] context. Flip "shown" in the JSON
// file to bring it back; the daemon compiles the same file in. Stored todos are
// untouched either way. While it is hidden, the project's todos (the Backlog
// panel) are labelled "Todos".
//
// An object, so the specs that cover the panel can turn it on.
import config from "./user-todos-switch.json";

export const userTodosSwitch = { shown: config.shown };
