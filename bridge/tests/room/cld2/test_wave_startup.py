"""Cancellation while a wave is starting its lane wrappers."""

from contextlib import redirect_stdout
import io
import json
import os
import signal
import unittest
from unittest import mock

from bridge.room.ext import wave


class WaveStartupTests(unittest.TestCase):
    def test_signal_during_spawn_cancels_started_wrapper_and_stops_launch(self):
        first, second = ("lane-a", "run-a"), ("lane-b", "run-b")
        commands = {first: (["first"], None), second: (["second"], None)}
        wrapper = mock.Mock()
        wrapper.poll.return_value = None
        wrapper.wait.return_value = -signal.SIGTERM
        handlers = {}

        def install(number, handler):
            previous = handlers.get(number, signal.SIG_DFL)
            handlers[number] = handler
            return previous

        def spawn(*args, **kwargs):
            handler = handlers.get(signal.SIGTERM)
            if handler is not None:
                handler(signal.SIGTERM, None)
            return wrapper

        out = io.StringIO()
        launched = []
        with (
            mock.patch.object(wave, "_read_manifest", return_value=("demo", commands)),
            mock.patch.object(wave, "_terminal_history", return_value={}),
            mock.patch.object(signal, "signal", side_effect=install),
            mock.patch.object(wave.subprocess, "Popen", side_effect=spawn) as popen,
            redirect_stdout(out),
        ):
            if os.name == "nt":
                from bridge.room.ext import supervise

                def synthetic_launch(command, jobs, **streams):
                    # The Windows launch path pins a kernel job object to a real
                    # process handle; the synthetic wrapper stands in for it and
                    # the launch count observes the same one-lane boundary.
                    launched.append(command)
                    return spawn(command, **streams), mock.Mock(terminate=lambda: None)

                with mock.patch.object(supervise, "_launch_windows",
                                       side_effect=synthetic_launch):
                    code = wave.main(["--manifest", "manifest.json"])
            else:
                code = wave.main(["--manifest", "manifest.json"])

        self.assertEqual(popen.call_count if os.name != "nt" else len(launched), 1)
        # POSIX forwards the caught signal verbatim. On Windows the wrappers sit
        # in a fresh process group outside console routing, so the only graceful
        # group-wide cancellation event is CTRL_BREAK_EVENT; Popen.send_signal
        # would map SIGTERM onto TerminateProcess, which is not a graceful stop.
        forwarded = signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM
        wrapper.send_signal.assert_called_once_with(forwarded)
        wrapper.wait.assert_called_once()
        self.assertEqual(code, 1)
        rows = json.loads(out.getvalue())["wave"]["lanes"]
        self.assertEqual([(row["state"], row["reason"], row["exit"]) for row in rows], [
            ("failed", "wrapper:SIGTERM", 128 + signal.SIGTERM),
            ("failed", "wrapper:SIGTERM", None),
        ])
        expected_handlers = {signal.SIGTERM: signal.SIG_DFL,
                             signal.SIGINT: signal.SIG_DFL}
        if os.name == "nt":
            # The wave also routes the console-break analogue on Windows.
            expected_handlers[signal.SIGBREAK] = signal.SIG_DFL
        self.assertEqual(handlers, expected_handlers)
