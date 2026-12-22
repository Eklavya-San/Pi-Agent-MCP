#!/usr/bin/env bash
# setup.sh: Automated 1-command installer and environment configurator for pi-agent-mcp

set -e

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MCP_SERVER_PATH="${REPO_DIR}/build/mcp.js"

echo "=========================================================="
echo "⚡ pi-agent-mcp: Automated Setup & Configurator"
echo "=========================================================="

# 1. Check Node.js runtime
if ! command -v node >/dev/null 2>&1; then
  echo "❌ Error: Node.js is required. Please install Node.js >= 20."
  exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 20 ]; then
  echo "⚠️  Warning: Node.js version is < 20 (detected $(node -v)). Node 20+ is recommended."
fi

# 2. Check for Pi CLI binary
if command -v pi >/dev/null 2>&1; then
  echo "✅ Pi binary found in PATH: $(which pi) ($(pi --version 2>/dev/null || true))"
elif [ -n "${PI_BIN}" ] && [ -x "${PI_BIN}" ]; then
  echo "✅ Pi binary configured via PI_BIN: ${PI_BIN}"
else
  echo "⚠️  Warning: 'pi' binary not found in PATH."
  echo "   Please install pi CLI (e.g. npm install -g @mako10k/pi or ensure it is in PATH)."
  echo "   Or set: export PI_BIN=\"/path/to/pi\""
fi

# 3. Build local repository from source
echo "📦 Installing dependencies and compiling TypeScript..."
cd "${REPO_DIR}"
npm install
npm run build
echo "✅ Build completed successfully (${MCP_SERVER_PATH})."
echo "✅ Web UI companion compiled (${REPO_DIR}/build/web.js)."

# 4. Make CLI and helper binaries executable
chmod +x "${REPO_DIR}/bin/pi-live" "${REPO_DIR}/bin/pi-stream.js" 2>/dev/null || true
echo "✅ CLI binaries configured with executable permissions."

# 5. Antigravity IDE Integration Auto-Install
ANTIGRAVITY_CONFIG="${HOME}/.gemini/config"
if [ -d "${HOME}/.gemini" ]; then
  echo ""
  echo "🤖 Google Antigravity detected. Installing dual-agent integrations..."
  mkdir -p "${ANTIGRAVITY_CONFIG}/agents"
  mkdir -p "${ANTIGRAVITY_CONFIG}/rules"
  mkdir -p "${ANTIGRAVITY_CONFIG}/skills/pi-orchestration"

  # Clean up legacy dsh-era assets if present
  rm -rf "${ANTIGRAVITY_CONFIG}/skills/dsh-orchestration"
  rm -f "${ANTIGRAVITY_CONFIG}/rules/freetoken-delegation.md"
  rm -f "${ANTIGRAVITY_CONFIG}/agents/dsh-worker.md"

  # Copy agents
  cp -f "${REPO_DIR}/integrations/antigravity/agents/"*.md "${ANTIGRAVITY_CONFIG}/agents/" 2>/dev/null || true
  # Copy rules
  cp -f "${REPO_DIR}/integrations/antigravity/rules/AGENTS.md" "${ANTIGRAVITY_CONFIG}/rules/" 2>/dev/null || true
  # Copy skill
  cp -f "${REPO_DIR}/integrations/antigravity/skills/pi-orchestration/SKILL.md" "${ANTIGRAVITY_CONFIG}/skills/pi-orchestration/" 2>/dev/null || true

  echo "✅ Installed pi-worker and reviewer-worker subagents into ${ANTIGRAVITY_CONFIG}/agents/"
  echo "✅ Installed AGENTS.md dual-agent rule into ${ANTIGRAVITY_CONFIG}/rules/"
  echo "✅ Installed pi-orchestration skill into ${ANTIGRAVITY_CONFIG}/skills/"

  # Update Antigravity mcp_config.json automatically if present
  MCP_CONFIG="${ANTIGRAVITY_CONFIG}/mcp_config.json"
  if [ -f "${MCP_CONFIG}" ]; then
    echo "🔧 Updating Antigravity MCP config to register pi-agent..."
    node -e "
      const fs = require('fs');
      const p = process.argv[1];
      const serverPath = process.argv[2];
      let cfg = {};
      try {
        cfg = JSON.parse(fs.readFileSync(p, 'utf-8'));
      } catch (err) {
        cfg = {};
      }
      cfg.mcpServers = cfg.mcpServers || {};
      cfg.mcpServers['pi-agent'] = {
        command: 'node',
        args: [serverPath],
        env: {
          OLLAMA_BASE_URL: 'http://127.0.0.1:11434/v1',
          OLLAMA_MODEL: 'qwen2.5-coder:32b',
          PI_DEFAULT_PROVIDER: 'ollama'
        }
      };
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf-8');
    " "${MCP_CONFIG}" "${MCP_SERVER_PATH}"
    echo "✅ Updated ${MCP_CONFIG} with active build path."
  fi
fi

echo ""
echo "=========================================================="
echo "🎉 Setup complete! Add pi-agent-mcp to your AI tools:"
echo "=========================================================="
echo ""
echo "👉 For Antigravity (~/.gemini/config/mcp_config.json):"
cat << EOF
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["${MCP_SERVER_PATH}"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
EOF
echo ""
echo "👉 For Claude Desktop (claude_desktop_config.json):"
cat << EOF
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["${MCP_SERVER_PATH}"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
EOF
echo ""
echo "👉 For Cursor (.cursor/mcp.json):"
cat << EOF
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["${MCP_SERVER_PATH}"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
EOF
echo ""
echo "See .env.example for custom OpenAI-compatible servers, NVIDIA NIM, or OpenRouter."
echo ""
echo "=========================================================="
echo "🌐 Web UI Companion Dashboard (Port 7081)"
echo "=========================================================="
echo "Launch the real-time visual monitoring dashboard:"
echo "  • CLI Runner:     npm run web (or: node build/web.js --port 7081)"
echo "  • Background MCP: call 'pi_web_start'"
echo "  • Dashboard URL:  http://127.0.0.1:7081"
echo "  • Stop Daemon:    call 'pi_web_stop'"
echo ""
echo "Features: Live worker monitoring, SSE terminal streaming, 1-click abort, and provider testing."
echo "=========================================================="
echo ""
echo "To verify server and provider health anytime, run: npm run doctor"
