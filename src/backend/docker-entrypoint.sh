#!/bin/sh
# Run as root, then drop to the unprivileged appuser.
#
# The data directory may come from a bind mount whose owner is root (e.g. a
# freshly-created ./data in CI). Without fixing ownership here, the non-root
# appuser cannot create the SQLite DB or uploads/ and the app never becomes
# healthy. Chown every boot so any mount works.
set -eu

chown -R appuser:appuser "$DATA_DIR"

exec su -s /bin/sh appuser -c \
  "exec uvicorn app.main:app --host 0.0.0.0 --port 8000"
