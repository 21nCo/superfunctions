import subprocess
import sys


def test_logfn_imports_without_the_http_extra() -> None:
    code = (
        "import sys; sys.modules['superfunctions'] = None; import logfn; logfn.create_logger('app').info('ok')\n"
        "assert 'logfn.http' not in sys.modules\n"
        "try:\n    import logfn.http\nexcept ImportError:\n    pass\nelse:\n    raise SystemExit('expected ImportError')"
    )
    subprocess.run([sys.executable, "-c", code], check=True, timeout=60)
