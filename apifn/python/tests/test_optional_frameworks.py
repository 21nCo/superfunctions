from __future__ import annotations

import sys

import pytest

import apifn


@pytest.mark.parametrize("framework", ["fastapi", "flask"])
def test_missing_framework_names_the_install_extra(framework, monkeypatch):
    monkeypatch.setitem(sys.modules, framework, None)

    introspect = getattr(apifn, f"introspect_{framework}")
    with pytest.raises(ImportError, match=rf"apifn\[{framework}\]"):
        introspect(object(), apifn.ApifnConfig(title="Test", version="1.0.0"))
