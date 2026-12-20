# A swamp remote worker that can run Codex and Claude Code through
# @swamp/agent-runner.
#
# The swamp version must be that of the serve it connects to. `deploy` passes
# another image here when serve has another version.
ARG SWAMP_IMAGE=swampclub/swamp:20261214.183429.0-sha.7af46dc9@sha256:461ae338e944c91c98dfd1cd27b0a42d2e0d5caeeda9fc7552a9a7de013d08c0

FROM scratch AS codex-arm64
ADD --checksum=sha256:8a712f8d26f108851f47c6c0ae84d6992b2e885bf5ef7754327824226307c233 https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-arm64.tgz /codex.tgz

FROM scratch AS codex-amd64
ADD --checksum=sha256:d30846a4ec4cf6176887936b204af7cf2125c06869958194856a4cc5d08e4810 https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz /codex.tgz

FROM codex-${TARGETARCH} AS codex

FROM scratch AS claude-arm64
ADD --checksum=sha256:c8cb45c2b0d99c8ff8c8d5c82bee3164a367da500de74635afb656278edf8588 https://downloads.claude.ai/claude-code-releases/2.1.352/linux-arm64/claude /claude

FROM scratch AS claude-amd64
ADD --checksum=sha256:8bc94a846d365351c589c3e249b3c15de0f4fa7b17e32b903ad137d9cfdfa2fa https://downloads.claude.ai/claude-code-releases/2.1.352/linux-x64/claude /claude

FROM claude-${TARGETARCH} AS claude

FROM ${SWAMP_IMAGE}

# The versions agent-runner must be asked for, read from here by the proof.
ENV CODEX_VERSION=0.179.0 CLAUDE_VERSION=2.1.352

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git perl sudo \
  && rm -rf /var/lib/apt/lists/*

# `agent` runs the agents; `swamp` runs the worker. `no-dump` has no members and
# owns nothing: see run-as-agent. Git must not take a directory for a bare
# repository because the agent put the right files in it.
RUN useradd --create-home --user-group --shell /bin/bash agent \
  && groupadd --system no-dump \
  && usermod --append --groups agent swamp \
  && printf '[safe]\n\tdirectory = *\n' > /home/agent/.gitconfig \
  && git config --system safe.bareRepository explicit

RUN --mount=type=bind,from=codex,source=/codex.tgz,target=/tmp/codex.tgz \
  mkdir /opt/codex \
  && tar --extract --gzip --file /tmp/codex.tgz --directory /opt/codex \
    --strip-components 3 --no-same-owner --wildcards \
    --exclude '*/codex-resources/voice' 'package/vendor/*'

COPY --from=claude --chmod=0755 /claude /opt/claude/claude

COPY codex.toml /etc/codex/config.toml
COPY claude.json /etc/claude-code/managed-settings.json
COPY --chmod=0440 sudoers /etc/sudoers.d/run-as-agent
COPY --chmod=0755 run-as-agent /usr/local/libexec/run-as-agent
COPY --chmod=0755 check-isolation /usr/local/libexec/check-isolation
COPY --chmod=0755 entrypoint /usr/local/bin/worker-entrypoint

# agent-runner runs the CLI it finds in its cache under the worker's directory,
# so the launcher goes there. The cache belongs to root: asking for any other
# version fails instead of downloading one that would run as the worker's user.
COPY --chmod=0755 agent-launcher /workspace/.swamp/agent-runner/bin/codex/${CODEX_VERSION}/vendor/codex
COPY --chmod=0755 agent-launcher /workspace/.swamp/agent-runner/bin/claude/${CLAUDE_VERSION}/claude
RUN chown swamp:swamp /workspace

# Starts as root and drops to `swamp`, so that the tokens in the container's
# environment stay out of reach of both other users.
ENTRYPOINT ["/tini", "-s", "--", "worker-entrypoint"]
