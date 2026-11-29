"""Generate a private receipt without changing pytest's configured reporter."""

from pathlib import Path


class ReceiptReporter:
    def __init__(self, factory, report):
        self.report = report
        self.staging = report.with_suffix(".partial")
        self.reporter = factory(str(self.staging), None, family="xunit1")

    def _record(self, hook, *args):
        if self.reporter is None:
            return False
        try:
            getattr(self.reporter, hook)(*args)
        except Exception:
            # An unavailable receipt must not change the test process outcome.
            self.reporter = None
            return False
        return True

    def pytest_sessionstart(self):
        self._record("pytest_sessionstart")

    def pytest_runtest_logreport(self, report):
        self._record("pytest_runtest_logreport", report)

    def pytest_collectreport(self, report):
        self._record("pytest_collectreport", report)

    def pytest_internalerror(self, excrepr):
        self._record("pytest_internalerror", excrepr)

    def pytest_sessionfinish(self):
        if self._record("pytest_sessionfinish"):
            try:
                self.staging.replace(self.report)
            except OSError:
                pass


def pytest_configure(config):
    if hasattr(config, "workerinput"):
        return
    # Reuse pytest's native accounting and xdist handling when available.
    junitxml = config.pluginmanager.get_plugin("junitxml")
    factory = getattr(junitxml, "LogXML", None)
    if factory is None:
        return
    try:
        receipt = ReceiptReporter(factory, Path(__file__).with_name("report.xml"))
        config.pluginmanager.register(receipt, name=__name__ + "_reporter")
    except Exception:
        pass
