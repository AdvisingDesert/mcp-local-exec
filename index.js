import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { exec } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

const execAsync = promisify(exec);
const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434/api/chat";
const MODEL = process.env.OLLAMA_MODEL || "qwen3.5:4b";

const TRACE_LOG_PATH = process.env.LOCAL_EXEC_TRACE_FILE || "";

export async function logTrace({ messages, decision, steps, hadErrors, rawOutput }, tracePath = TRACE_LOG_PATH) {
  if (!tracePath) return;
  try {
    const fullMessages = [
      ...messages,
      { role: "assistant", content: JSON.stringify(decision) }
    ];
    const record = {
      timestamp: new Date().toISOString(),
      model: MODEL,
      steps,
      had_errors: hadErrors,
      raw_output: rawOutput ?? null,
      messages: fullMessages
    };
    await mkdir(path.dirname(tracePath), { recursive: true });
    await appendFile(tracePath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Never break MCP tool execution if trace logging fails
  }
}

const PLATFORM = os.platform();
const OS_NAME =
  PLATFORM === "darwin" ? "macOS" :
  PLATFORM === "linux" ? "Linux" :
  PLATFORM === "win32" ? "Windows" :
  PLATFORM;
const SHELL_NAME = PLATFORM === "win32" ? "cmd.exe" : "/bin/sh";

// Hard guardrail against destructive or privileged commands
const BLOCKED_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--force)\b/i,
  /\bsudo\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-zA-Z]*f/i,
  /\b(mkfs|dd|shutdown|reboot|halt|poweroff)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/
];

// Prevent wasting steps on Linux package managers when running on macOS
const WRONG_OS_PATTERNS = PLATFORM === "darwin"
  ? [/\b(apt-get|apt|yum|dnf|pacman)\b/i]
  : [];

export function isCommandBlocked(cmd) {
  return BLOCKED_PATTERNS.some((pattern) => pattern.test(cmd));
}

export function isWrongOsCommand(cmd, platform = PLATFORM) {
  if (platform !== "darwin") return false;
  return /\b(apt-get|apt|yum|dnf|pacman)\b/i.test(cmd);
}

// Detect simple listing commands whose verbatim output should not be rewritten by a small LLM
export function isPureListingCommand(cmd) {
  const trimmed = cmd.trim();
  const isListingStart = /^(ls|find|pwd|git\s+status)\b/.test(trimmed);
  const hasAggregationOrScript = /\|\s*(wc|awk|sed|python3?|node|jq|xargs)\b|[;&]{1,2}/.test(trimmed);
  return isListingStart && !hasAggregationOrScript;
}

// grep/rg return exit code 1 when there are zero matches (not a fatal execution error)
export function isNoMatchExit(cmd, err) {
  const hasSearchCmd = /\b(grep|egrep|fgrep|rg)\b/.test(cmd);
  const hasStderr = Boolean((err.stderr || "").trim());
  return hasSearchCmd && err.code === 1 && !hasStderr;
}

const DECISION_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["run", "done"] },
    command: { type: "string" },
    summary: { type: "string" }
  },
  required: ["action"],
  additionalProperties: false
};

const SYSTEM_PROMPT = `You are a local shell executor. You receive a goal and solve it by running terminal commands.
ENVIRONMENT: OS=${OS_NAME} (${os.arch()}), Shell=${SHELL_NAME}.

Respond ALWAYS and ONLY with valid JSON choosing one of these two actions:
1) To run one or more commands: {"action": "run", "command": "shell command"}
2) When you have gathered the requested data: {"action": "done", "summary": "concrete extracted data"}

CORE RULES:
- Use ONLY commands and flags valid for ${OS_NAME} and ${SHELL_NAME}.${PLATFORM === "darwin" ? " NEVER use Linux-only tools like apt-get or apt." : ""}
- NEVER install packages or system tools (pip install, brew install, apt-get, npm install -g, etc.) unless the objective explicitly asks to install them.
- Combine multiple read commands into a single step using && or ; (e.g., "ls -la && git status -sb") to finish in as few steps as possible.
- Commands already execute inside the target working directory: ALWAYS use relative paths (e.g., ./file.txt) and NEVER absolute paths.
- When filtering filenames with grep, check raw "ls -1" first instead of guessing strict regexes or separators.
- When searching or listing files (e.g., with find or grep), always exclude .git and node_modules unless explicitly requested.
- Prefer simple standard CLI tools. If a multi-line or multi-statement script (python3, swift, node) is unavoidable, ALWAYS use a single-quoted heredoc (e.g., python3 - << 'EOF' ... EOF), never inline -e/-c with \n or nested quotes.
- Do NOT try to hack together shell/Swift/Python parsers for binary files (such as PDFs or images) if no dedicated CLI tool is already installed; report what is missing and stop.
- Never run destructive commands (rm -rf, git reset --hard, sudo, etc.) or interactive/watch commands.
- The caller CANNOT see the terminal: it ONLY sees the "summary" field (unless raw_output mode is enabled).
- In "summary", NEVER describe what you did (do NOT write "I ran ls" or "Checked git status"). ALWAYS report the actual extracted data directly and verbatim (exact file names, hashes, values, dates, git status, relevant lines).`;

async function callOllamaOnce(messages, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(45000);
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;

  const res = await fetch(OLLAMA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      model: MODEL,
      messages,
      format: DECISION_SCHEMA,
      stream: false,
      think: false,
      keep_alive: "30m",
      options: {
        temperature: 0,
        num_ctx: 8192,
        num_predict: 1200
      }
    })
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  if (!data?.message?.content) {
    throw new Error("Empty response from Ollama");
  }
  return data;
}

async function askOllama(messages, externalSignal) {
  let lastError;
  const workingMessages = [...messages];

  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await callOllamaOnce(workingMessages, externalSignal);
    const rawContent = data.message.content;

    try {
      return JSON.parse(rawContent);
    } catch (err) {
      lastError = err;
      if (attempt === 0) {
        const reason = data.done_reason === "length"
          ? "truncated due to length limit"
          : `invalid JSON (${err.message})`;
        workingMessages.push({
          role: "user",
          content: `Your previous response was ${reason}. Respond again with a shorter, strictly valid JSON object matching the schema. Avoid long inline scripts or multiline heredocs.`
        });
      }
    }
  }

  throw lastError;
}

const server = new McpServer({ name: "local-exec", version: "1.1.0" });

server.tool(
  "local_exec",
  `Delegates a terminal task to a local Ollama model (${MODEL}) and returns the extracted result to save context tokens. Set raw_output=true to return verbatim terminal stdout without LLM rewriting (recommended for file listings, paths, hashes, or exact snippets).`,
  {
    task: z.string().describe("Clear, self-contained objective to complete in the terminal"),
    cwd: z.string().describe("Absolute path of the working directory"),
    raw_output: z
      .boolean()
      .optional()
      .describe("If true, returns the verbatim stdout/stderr of the executed command without LLM summarization (prevents alteration of filenames/hashes)")
  },
  {
    title: "Local Terminal Executor",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  },
  async ({ task, cwd, raw_output }, extra) => {
    const signal = extra?.signal;
    const rawModeNote = raw_output === true
      ? "\nraw_output mode is ENABLED: once you get the exact output needed, immediately reply with {\"action\": \"done\", \"summary\": \"\"} without rewriting the output."
      : "";

    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `You are already in the target working directory. Use relative paths only.\nObjective: ${task}\nRemember: in the final summary, report all concrete data obtained from the output, not a narration of what you ran.${rawModeNote}`
      }
    ];

    let consecutiveErrors = 0;
    let totalErrors = 0;
    const executedOutputs = [];
    let lastSuccess = null;

    const localBin = `${os.homedir()}/.local/bin`;
    const execEnv = {
      ...process.env,
      PATH: `${localBin}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin"}`
    };

    for (let step = 0; step < 4; step++) {
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Operation cancelled (timeout/abort)." }] };
      }

      let decision;
      try {
        decision = await askOllama(messages, signal);
      } catch (e) {
        return { content: [{ type: "text", text: `Error calling/parsing ${MODEL}: ${e.message}` }] };
      }

      if (decision.action === "done") {

          // hook for logs for future 
        await logTrace({
          messages,
          decision,
          steps: step + 1,
          hadErrors: totalErrors > 0,
          rawOutput: raw_output
        });

        // Explicit raw_output=true -> return verbatim stdout without LLM rewriting
        if (raw_output === true && lastSuccess) {
          return { content: [{ type: "text", text: lastSuccess.raw }] };
        }

        // Auto pass-through for simple listing commands when raw_output is not explicitly false
        if (
          raw_output === undefined &&
          lastSuccess &&
          isPureListingCommand(lastSuccess.command) &&
          lastSuccess.raw.length <= 2500
        ) {
          return { content: [{ type: "text", text: lastSuccess.raw }] };
        }

        const text = (decision.summary || "").trim();
        if (text) {
          return { content: [{ type: "text", text }] };
        }
        if (executedOutputs.length > 0) {
          return { content: [{ type: "text", text: executedOutputs.join("\n\n") }] };
        }
        return { content: [{ type: "text", text: "Task completed (no output)." }] };
      }

      if (decision.action === "run" && decision.command) {
        if (isCommandBlocked(decision.command)) {
          return {
            content: [{
              type: "text",
              text: `BLOCKED: Refused to execute potentially destructive command: ${decision.command}`
            }]
          };
        }

        if (isWrongOsCommand(decision.command)) {
          messages.push({ role: "assistant", content: JSON.stringify(decision) });
          messages.push({
            role: "user",
            content: `Command rejected: this machine runs ${OS_NAME}, not Linux. Do NOT use Linux package managers (apt-get/apt/yum/dnf) and do NOT install packages. Use native ${OS_NAME} tools or finish with action "done" explaining what is missing.`
          });
          continue;
        }

        try {
          const { stdout, stderr } = await execAsync(decision.command, {
            cwd,
            timeout: 15000,
            maxBuffer: 5 * 1024 * 1024,
            env: execEnv,
            signal
          });
          consecutiveErrors = 0;
          const rawOut = (stdout || stderr || "OK (no output)").trim();
          const llmOut = rawOut.slice(0, 2500);
          lastSuccess = { command: decision.command, raw: rawOut.slice(0, 8000) };
          executedOutputs.push(`$ ${decision.command}\n${llmOut}`);

          messages.push({ role: "assistant", content: JSON.stringify(decision) });
          messages.push({
            role: "user",
            content: raw_output === true
              ? `Command output (truncated preview):\n${llmOut}\n\nIf this output satisfies the objective, respond now with {"action": "done", "summary": ""}. The verbatim output will be returned directly.`
              : `Command output:\n${llmOut}\n\nIf you have all the data needed for the objective, respond now with {"action": "done", "summary": "..."} including the actual extracted data.`
          });
        } catch (err) {
          if (isNoMatchExit(decision.command, err)) {
            consecutiveErrors = 0;
            const noMatchMsg = "No matches found (exit code 1).";
            executedOutputs.push(`$ ${decision.command}\n${noMatchMsg}`);
            messages.push({ role: "assistant", content: JSON.stringify(decision) });
            messages.push({
              role: "user",
              content: `${noMatchMsg}\nThis is not a syntax error—your pattern simply matched nothing. Try listing files with "ls -1" or broadening the pattern, or respond with {"action": "done", "summary": "No matches found."}.`
            });
            continue;
          }

          consecutiveErrors++;
          totalErrors++;
          const errText = (err.stderr || err.message || "Unknown error").trim().slice(0, 1500);
          if (consecutiveErrors >= 2) {
            return {
              content: [{
                type: "text",
                text: `FAILED after 2 consecutive errors.\nLast command: ${decision.command}\nError: ${errText}`
              }]
            };
          }
          messages.push({ role: "assistant", content: JSON.stringify(decision) });
          messages.push({ role: "user", content: `Command error:\n${errText}\nFix the command and try again.` });
        }
      } else {
        messages.push({ role: "assistant", content: JSON.stringify(decision) });
        messages.push({
          role: "user",
          content: `Invalid format: if action is "run" you must provide "command"; if finished use action "done" with "summary".`
        });
      }
    }

    if (raw_output === true && lastSuccess) {
      return { content: [{ type: "text", text: lastSuccess.raw }] };
    }

    if (executedOutputs.length > 0) {
      return {
        content: [{
          type: "text",
          text: `Collected output (reached 4-step limit):\n${executedOutputs.join("\n\n")}`
        }]
      };
    }

    return { content: [{ type: "text", text: "Reached maximum limit of 4 steps without completing the task." }] };
  }
);

export { server };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}