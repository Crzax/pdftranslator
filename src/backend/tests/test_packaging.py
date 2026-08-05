"""Guard against `requirements.txt` drifting from `pyproject.toml`.

The Docker image installs from requirements.txt (a plain file caches well as its
own layer), while local development installs from pyproject.toml. If the two
disagree, the container runs different versions than the tests did.
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def _package_name(spec: str) -> str:
    """Strip extras and version markers: `sqlalchemy[asyncio]>=2.0` -> `sqlalchemy`."""
    return re.split(r"[\[<>=!;]", spec, maxsplit=1)[0].strip().lower()


def _read_requirements() -> list[str]:
    text = (BACKEND_ROOT / "requirements.txt").read_text(encoding="utf-8")
    return [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]


def _read_pyproject_dependencies() -> list[str]:
    with (BACKEND_ROOT / "pyproject.toml").open("rb") as fh:
        return tomllib.load(fh)["project"]["dependencies"]


def test_requirements_and_pyproject_list_the_same_packages():
    assert {_package_name(s) for s in _read_requirements()} == {
        _package_name(s) for s in _read_pyproject_dependencies()
    }


def test_requirements_pin_a_minimum_version():
    """An unpinned dependency makes image builds non-reproducible."""
    for spec in _read_requirements():
        assert ">=" in spec or "==" in spec, f"{spec} 未指定版本下限"


def test_dockerfile_installs_from_requirements():
    dockerfile = (BACKEND_ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "requirements.txt" in dockerfile
    # Non-root is a deployment requirement, not an accident; keep it enforced.
    # The entrypoint fixes /data ownership as root, then drops to appuser.
    entrypoint = (BACKEND_ROOT / "docker-entrypoint.sh").read_text(encoding="utf-8")
    assert "USER appuser" in dockerfile or "su -s /bin/sh appuser" in entrypoint
