"""Exercise GNU Screen input limits without a model request or a user session."""

import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import screen_sessions


@unittest.skipUnless(shutil.which('screen'), 'GNU Screen is required.')
class ScreenInputTests(unittest.TestCase):
    def test_light_terminal_appearance_removes_faint_without_losing_colors_bold_or_input(self):
        def attributes(data, marker):
            end = data.rfind(marker)
            self.assertGreaterEqual(end, 0)
            state = {'dim': False, 'bold': False, 'underline': False, 'reverse': False, 'fg': None}
            for match in re.finditer(rb'\x1b\[([0-9;]*)m', data[:end]):
                codes = [int(value or 0) for value in match[1].split(b';')]
                index = 0
                while index < len(codes):
                    code = codes[index]
                    if code == 0:
                        state = {'dim': False, 'bold': False, 'underline': False, 'reverse': False, 'fg': None}
                    elif code == 1:
                        state['bold'] = True
                    elif code == 2:
                        state['dim'] = True
                    elif code == 22:
                        state.update(dim=False, bold=False)
                    elif code in (4, 24):
                        state['underline'] = code == 4
                    elif code in (7, 27):
                        state['reverse'] = code == 7
                    elif code == 39:
                        state['fg'] = None
                    elif 30 <= code <= 37 or 90 <= code <= 97:
                        state['fg'] = code
                    elif code in (38, 48):
                        index += 2 if index + 1 < len(codes) and codes[index + 1] == 5 else 4
                    index += 1
            return state

        with tempfile.TemporaryDirectory(prefix='screen-readable-output-') as directory:
            root = Path(directory)
            ready, output = root / 'ready', root / 'input'
            emitter = root / 'emitter.py'
            emitter.write_text(
                'import os,pathlib,sys,tty\n'
                'tty.setraw(0)\n'
                'print("\\033[0mPLAIN_PROBE\\r\\n\\033[2mDIM_PROBE\\033[0m\\r\\n"\n'
                '      "\\033[2;34mBLUE_PROBE\\033[0m\\r\\n\\033[1mBOLD_PROBE\\033[0m\\r\\n"\n'
                '      "\\033[31mRED_PROBE\\033[0m\\r\\n\\033[1;2;4;7mATTR_PROBE\\033[0m",flush=True)\n'
                'pathlib.Path(sys.argv[1]).touch()\n'
                'with pathlib.Path(sys.argv[2]).open("ab",buffering=0) as out:\n'
                ' while True:\n'
                '  data=os.read(0,1024)\n'
                '  if not data: break\n'
                '  out.write(data)\n')
            name = f'screen-readable-output-{os.getpid()}'
            target = {'screen': name, 'window': '0'}
            child = subprocess.Popen(
                ['screen', '-U', '-DmS', name, sys.executable, str(emitter), str(ready), str(output)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                deadline = time.monotonic() + 5
                while not ready.exists() and time.monotonic() < deadline:
                    time.sleep(.05)
                self.assertTrue(ready.exists())
                # Exercise an old server with no appearance mapping installed.
                screen_sessions.command(['screen', '-S', name, '-X', 'attrcolor', 'd'])
                with screen_sessions.screen_attachment(target) as (_, drain):
                    before = drain(.2)
                screen_sessions.refresh_screen_appearance(target)
                with screen_sessions.screen_attachment(target) as (_, drain):
                    after = drain(.2)
                self.assertTrue(attributes(before, b'DIM_PROBE')['dim'])
                self.assertFalse(attributes(after, b'DIM_PROBE')['dim'])
                self.assertFalse(attributes(after, b'BLUE_PROBE')['dim'])
                self.assertEqual(attributes(after, b'BLUE_PROBE')['fg'], 34)
                self.assertTrue(attributes(after, b'BOLD_PROBE')['bold'])
                self.assertEqual(attributes(after, b'RED_PROBE')['fg'], 31)
                combined = attributes(after, b'ATTR_PROBE')
                self.assertFalse(combined['dim'])
                self.assertTrue(all(combined[key] for key in ('bold', 'underline', 'reverse')))
                self.assertEqual(attributes(after, b'PLAIN_PROBE'), attributes(before, b'PLAIN_PROBE'))
                self.assertEqual(output.read_bytes(), b'')
            finally:
                subprocess.run(['screen', '-S', name, '-X', 'quit'], capture_output=True, timeout=5)
                child.wait(timeout=5)

    def test_side_switch_prefix_forwards_control_byte_without_changing_normal_input(self):
        with tempfile.TemporaryDirectory(prefix='screen-side-shortcut-') as directory:
            root = Path(directory)
            ready, output = root / 'ready', root / 'input'
            reader = root / 'reader.py'
            reader.write_text(
                'import os,pathlib,sys,tty\n'
                'tty.setraw(0)\n'
                'pathlib.Path(sys.argv[1]).touch()\n'
                'with pathlib.Path(sys.argv[2]).open("ab",buffering=0) as output:\n'
                ' while True:\n'
                '  data=os.read(0,1024)\n'
                '  if not data: break\n'
                '  output.write(data)\n')
            name = f'screen-side-shortcut-{os.getpid()}'
            target = {'screen': name, 'window': '0'}
            child = subprocess.Popen(
                ['screen', '-U', '-DmS', name, sys.executable, str(reader), str(ready), str(output)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                deadline = time.monotonic() + 5
                while not ready.exists() and time.monotonic() < deadline:
                    time.sleep(.05)
                self.assertTrue(ready.exists())
                # Simulate a server created before ~/.screenrc gained the
                # shortcut. Reloading its application does not refresh keys.
                screen_sessions.command(['screen', '-S', name, '-X', 'bind', '/'])
                with screen_sessions.screen_attachment(target) as (keyboard, drain):
                    os.write(keyboard, b'\x01/')
                    drain(.2)
                self.assertEqual(output.read_bytes(), b'')
                screen_sessions.refresh_screen_shortcuts(target)
                with screen_sessions.screen_attachment(target) as (keyboard, drain):
                    os.write(keyboard, b'/\x1f\x01/')
                    drain(.3)
                self.assertEqual(output.read_bytes(), b'/\x1f\x1f')
            finally:
                subprocess.run(['screen', '-S', name, '-X', 'quit'], capture_output=True, timeout=5)
                child.wait(timeout=5)

    def test_leaving_scrollback_search_never_sends_escape_to_the_application(self):
        with tempfile.TemporaryDirectory(prefix='screen-live-view-test-') as directory:
            root = Path(directory)
            ready, output = root / 'ready', root / 'input'
            reader = root / 'reader.py'
            reader.write_text(
                'import os,pathlib,sys,tty\n'
                'tty.setraw(0)\n'
                'print("\\r\\n".join("History line %03d"%i for i in range(100)),flush=True)\n'
                'pathlib.Path(sys.argv[1]).touch()\n'
                'with pathlib.Path(sys.argv[2]).open("ab",buffering=0) as output:\n'
                ' while True:\n'
                '  data=os.read(0,1024)\n'
                '  if not data: break\n'
                '  output.write(data)\n')
            name = f'screen-live-view-test-{os.getpid()}'
            child = subprocess.Popen(
                ['screen', '-U', '-DmS', name, sys.executable, str(reader), str(ready), str(output)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            target = {'screen': name, 'window': '0'}
            try:
                deadline = time.monotonic() + 5
                while not ready.exists() and time.monotonic() < deadline:
                    time.sleep(.05)
                self.assertTrue(ready.exists())
                # Start with no overlay, then with an unfinished copy-mode search.
                for searching in (False, True):
                    with self.subTest(searching=searching):
                        if searching:
                            with screen_sessions.screen_attachment(target) as (keyboard, drain):
                                os.write(keyboard, b'\x01[/History')
                                drain(.2)
                        screen_sessions.live_view(target, root)
                        screen_sessions.stuff(target, 'OK')
                        time.sleep(.15)
                        self.assertEqual(output.read_bytes(), b'OK' * (1 + int(searching)))
            finally:
                subprocess.run(['screen', '-S', name, '-X', 'quit'], capture_output=True, timeout=5)
                child.wait(timeout=5)

    def test_long_resume_commands_and_unicode_arrive_without_silent_truncation(self):
        with tempfile.TemporaryDirectory(prefix='screen-input-test-') as directory:
            root = Path(directory)
            reader = root / 'reader.py'
            reader.write_text(
                'import pathlib,sys\n'
                'pathlib.Path(sys.argv[1]).touch()\n'
                'pathlib.Path(sys.argv[2]).write_text(sys.stdin.readline())\n')
            for index, payload in enumerate([
                    "codex resume exact-thread '" + 'Continue the saved verification. ' * 50 + "'",
                    'UTF-8 ' + '\U0001f642' * 300]):
                with self.subTest(index=index):
                    name = f'screen-input-test-{os.getpid()}-{index}'
                    ready, output = root / f'ready-{index}', root / f'output-{index}'
                    child = subprocess.Popen(
                        ['screen', '-U', '-DmS', name, sys.executable, str(reader), str(ready), str(output)],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    try:
                        deadline = time.monotonic() + 5
                        while not ready.exists() and time.monotonic() < deadline:
                            time.sleep(.05)
                        self.assertTrue(ready.exists(), 'The isolated Screen reader did not start.')
                        screen_sessions.enter_command({'screen': name, 'window': '0'}, payload)
                        deadline = time.monotonic() + 5
                        while not output.exists() and time.monotonic() < deadline:
                            time.sleep(.05)
                        self.assertTrue(output.exists(), 'Screen dropped the submitted command.')
                        self.assertEqual(output.read_text(), payload + '\n')
                    finally:
                        subprocess.run(['screen', '-S', name, '-X', 'quit'], capture_output=True, timeout=5)
                        child.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
