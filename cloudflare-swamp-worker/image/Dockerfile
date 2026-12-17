# A swamp remote worker that can run Codex through @swamp/agent-runner.
#
# The swamp tag must be the version of the serve it connects to.
FROM scratch AS codex-arm64
ADD --checksum=sha256:634b235ced4f217344ba3a3a3d6ed21decdf41c87e9a0f59477ae87c9335950d https://registry.npmjs.org/@openai/codex/-/codex-0.178.0-linux-arm64.tgz /codex.tgz

FROM scratch AS codex-amd64
ADD --checksum=sha256:8e5bdc15a331b143e1c35863af855f29c1d420d97d5548906aa412a0ba3058ef https://registry.npmjs.org/@openai/codex/-/codex-0.178.0-linux-x64.tgz /codex.tgz

FROM codex-${TARGETARCH} AS codex

FROM swampclub/swamp:20261214.183429.0-sha.7af46dc9@sha256:461ae338e944c91c98dfd1cd27b0a42d2e0d5caeeda9fc7552a9a7de013d08c0

# The version agent-runner must be asked for, read from here by the proof.
ENV CODEX_VERSION=0.178.0

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git sudo \
  && rm -rf /var/lib/apt/lists/*

# `agent` runs Codex; `swamp` runs the worker. `no-dump` has no members and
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

COPY codex.toml /etc/codex/config.toml
COPY --chmod=0440 sudoers /etc/sudoers.d/run-as-agent
COPY --chmod=0755 run-as-agent /usr/local/libexec/run-as-agent
COPY --chmod=0755 entrypoint /usr/local/bin/worker-entrypoint

# agent-runner runs the `codex` it finds in its cache under the worker's
# directory, so the launcher goes there. The cache belongs to root: asking for
# any other version fails instead of downloading a Codex that would run as the
# worker's own user.
COPY --chmod=0755 codex-launcher /workspace/.swamp/agent-runner/bin/codex/${CODEX_VERSION}/vendor/codex
RUN chown swamp:swamp /workspace

# Starts as root and drops to `swamp`, so that the tokens in the container's
# environment stay out of reach of both other users.
ENTRYPOINT ["/tini", "-s", "--", "worker-entrypoint"]
