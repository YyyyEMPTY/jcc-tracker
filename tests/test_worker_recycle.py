# -*- coding: utf-8 -*-
"""离线模拟：工作页 TTL 主动回收 / 闸门暂停与恢复立即重拉 / 异常退出退避。

不启动真实服务、不拉起真实 Edge、不结束任何真实进程：subprocess.Popen / taskkill / WMI 兜底清理全部用假对象替换。
运行：.venv\\Scripts\\python.exe tests\\test_worker_recycle.py
"""
import os
import sys
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
import server  # noqa: E402


class WorkerRecycleTest(unittest.TestCase):
    def setUp(self):
        self.logs, self.killed, self.sweeps, self.procs = [], [], [], []
        self.next_pid = 1000
        self._orig = (server._log, server._kill_worker_tree, server._sweep_worker_procs, server._edge_exe,
                      server.subprocess.Popen, server.WORKER_TTL,
                      server._gate.copy(), dict(server._jcc_worker), dict(server._jcc_state))

        def fake_log(msg):
            self.logs.append(msg)

        def fake_kill(pid):
            self.killed.append(pid)

        def fake_sweep():
            self.sweeps.append(time.time())
            return 0

        outer = self

        class FakePopen:
            def __init__(self, args, **kw):
                outer.next_pid += 1
                self.pid = outer.next_pid
                self.args = list(args) if isinstance(args, (list, tuple)) else [args]
                self.kw = kw
                self.alive = True
                self.returncode = None
                self.terminated = 0
                self.waited = 0
                outer.procs.append(self)

            def poll(self):
                return None if self.alive else (self.returncode if self.returncode is not None else 0)

            def terminate(self):
                self.terminated += 1
                self.alive = False
                self.returncode = 1

            def wait(self, timeout=None):
                self.waited += 1
                return self.poll()

        server._log = fake_log
        server._kill_worker_tree = fake_kill
        server._sweep_worker_procs = fake_sweep
        server._edge_exe = lambda: "fake-msedge.exe"
        server.subprocess.Popen = FakePopen
        server._gate.update(paused=False, avail=None, t=0.0)
        server._jcc_worker.update(p=None, born=0.0, ready=False, exits=[], next_try=0.0)
        server._jcc_state.update(t=0.0, data=None)

    def tearDown(self):
        (server._log, server._kill_worker_tree, server._sweep_worker_procs, server._edge_exe,
         server.subprocess.Popen, server.WORKER_TTL, gate, worker, jstate) = self._orig
        server._gate.update(gate)
        server._jcc_worker.clear()
        server._jcc_worker.update(worker)
        server._jcc_state.update(jstate)

    def start(self):
        server._launch_worker()
        p = server._jcc_worker["p"]
        self.assertIsNotNone(p)
        return p

    def test_01_launch_flags_born_and_no_duplicate(self):
        p = self.start()
        self.assertIn("--disable-gpu", p.args)
        self.assertIn("--disable-gpu-compositing", p.args)
        self.assertIn("--disable-accelerated-2d-canvas", p.args)
        self.assertNotIn("--disable-software-rasterizer", p.args)   # 刻意不加：避免无头页无法软件光栅/加载
        self.assertGreater(server._jcc_worker["born"], 0.0)
        self.assertFalse(server._jcc_worker["ready"])
        server._launch_worker()                                        # 已有存活工作页：不重复拉起
        self.assertEqual(len(self.procs), 1)

    def test_02_ttl_expiry_terminates_tree_and_relaunches_immediately(self):
        old = self.start()
        server._jcc_worker["born"] = time.time() - server.WORKER_TTL - 1.0
        server._worker_guard_tick()
        new = server._jcc_worker["p"]
        self.assertIsNotNone(new)
        self.assertIsNot(new, old)
        self.assertFalse(old.alive)                                   # 旧工作页被 terminate
        self.assertEqual(old.terminated, 1)
        self.assertEqual(self.killed, [old.pid])                      # 先 taskkill /T /F 杀旧进程树
        self.assertGreaterEqual(len(self.sweeps), 1)                  # 再做 .worker_profile 命令行兜底清理
        self.assertEqual(len(self.procs), 2)                          # 同一轮里立即拉起新工作页
        self.assertEqual(server._jcc_worker["exits"], [])             # TTL 主动回收不计异常退出
        self.assertEqual(server._jcc_worker["next_try"], 0.0)         # 不触发退避
        self.assertGreater(server._jcc_worker["born"], 0.0)
        self.assertTrue(any("TTL=" in s and "主动回收" in s for s in self.logs))

    def test_03_repeated_ttl_recycles_never_trigger_backoff(self):
        p = self.start()
        for i in range(4):                                            # 连续 4 次 TTL 回收
            server._jcc_worker["born"] = time.time() - server.WORKER_TTL - 1.0
            server._worker_guard_tick()
            self.assertEqual(len(self.procs), i + 2)
            self.assertIsNot(server._jcc_worker["p"], p)
            p = server._jcc_worker["p"]
            self.assertIsNotNone(p)
            self.assertEqual(server._jcc_worker["exits"], [])
            self.assertEqual(server._jcc_worker["next_try"], 0.0)
        self.assertTrue(all(not x.alive for x in self.procs[:-1]))

    def test_04_gate_low_pauses_and_kills_but_never_relaunches_while_paused(self):
        old = self.start()
        orig_avail = server._avail_commit
        try:
            server._avail_commit = lambda: 1500 * 1048576               # 低于 1536MB 阈值
            server._gate["t"] = 0.0
            server._gate_check(time.time())
            self.assertTrue(server._gate["paused"])
            self.assertIsNone(server._jcc_worker["p"])
            self.assertFalse(old.alive)
            self.assertEqual(self.killed, [old.pid])
            self.assertEqual(len(server._jcc_worker["exits"]), 1)      # 闸门 terminate 可计入异常退出
            for _ in range(5):
                server._worker_guard_tick()
            self.assertIsNone(server._jcc_worker["p"])                 # 暂停期间不拉
            self.assertEqual(len(self.procs), 1)
            # 迟滞：回升到 2000MB（≥1536 但 <2560）仍保持暂停、不拉
            server._avail_commit = lambda: 2000 * 1048576
            server._gate["t"] = 0.0
            server._gate_check(time.time())
            self.assertTrue(server._gate["paused"])
            self.assertIsNone(server._jcc_worker["p"])
            server._worker_guard_tick()
            self.assertEqual(len(self.procs), 1)
            # 回升 >= 2560MB：同一次 _gate_check 里立即恢复并拉起工作页（不等 5~60 秒后的下一轮守护）
            server._avail_commit = lambda: 2600 * 1048576
            server._gate["t"] = 0.0
            server._gate_check(time.time())
            self.assertFalse(server._gate["paused"])
            self.assertIsNotNone(server._jcc_worker["p"])
            self.assertEqual(len(self.procs), 2)
            self.assertEqual(len(server._jcc_worker["exits"]), 1)
        finally:
            server._avail_commit = orig_avail

    def test_05_three_abnormal_exits_in_180s_back_off_300s_then_recover(self):
        p = self.start()
        p.alive, p.returncode = False, 1                              # 第 1 次异常退出（崩溃）
        server._worker_guard_tick()
        self.assertEqual(len(self.procs), 2)
        self.assertEqual(len(server._jcc_worker["exits"]), 1)
        p = server._jcc_worker["p"]
        p.alive, p.returncode = False, 1                              # 第 2 次
        server._worker_guard_tick()
        self.assertEqual(len(self.procs), 3)
        self.assertEqual(len(server._jcc_worker["exits"]), 2)
        p = server._jcc_worker["p"]
        p.alive, p.returncode = False, 9                              # 第 3 次 → 退避
        t0 = time.time()
        server._worker_guard_tick()
        self.assertEqual(len(self.procs), 3)
        self.assertIsNone(server._jcc_worker["p"])
        self.assertGreaterEqual(server._jcc_worker["next_try"], t0 + server._BACKOFF - 1.0)
        server._worker_guard_tick()
        server._worker_guard_tick()                                   # 退避期内反复 tick 不拉
        self.assertEqual(len(self.procs), 3)
        self.assertTrue(any("退避" in s or "再试" in s for s in self.logs))
        # 退避到期 + 180 秒窗口滑过后才重新拉起
        server._jcc_worker["next_try"] = time.time() - 0.1
        server._jcc_worker["exits"] = [time.time() - server._EXIT_WINDOW - 1.0] * 3
        server._worker_guard_tick()
        self.assertEqual(len(self.procs), 4)
        self.assertIsNotNone(server._jcc_worker["p"])

    def test_06_gate_kills_counted_three_times_in_window_also_back_off(self):
        orig_avail = server._avail_commit
        try:
            for i in range(3):
                if i == 0:
                    self.start()
                else:
                    server._avail_commit = lambda: 2600 * 1048576       # 恢复：立即重拉
                    server._gate["t"] = 0.0
                    server._gate_check(time.time())
                    self.assertEqual(len(self.procs), i + 1)
                server._avail_commit = lambda: 1400 * 1048576           # 闸门杀掉并计入
                server._gate["t"] = 0.0
                server._gate_check(time.time())
                self.assertTrue(server._gate["paused"])
                self.assertIsNone(server._jcc_worker["p"])
            self.assertEqual(len(server._jcc_worker["exits"]), 3)
            server._avail_commit = lambda: 3000 * 1048576               # 恢复时已 ≥3 次：这次不立即拉，先退避
            server._gate["t"] = 0.0
            server._gate_check(time.time())
            self.assertFalse(server._gate["paused"])
            self.assertIsNone(server._jcc_worker["p"])
            self.assertEqual(len(self.procs), 3)
            self.assertGreater(server._jcc_worker["next_try"], time.time() + server._BACKOFF - 5.0)
            server._worker_guard_tick()
            self.assertEqual(len(self.procs), 3)
        finally:
            server._avail_commit = orig_avail

    def test_07_ttl_while_paused_only_reaps_no_relaunch(self):
        old = self.start()
        server._gate["paused"] = True
        server._jcc_worker["born"] = time.time() - server.WORKER_TTL - 1.0
        server._worker_guard_tick()
        self.assertFalse(old.alive)
        self.assertIsNone(server._jcc_worker["p"])
        self.assertEqual(len(self.procs), 1)
        self.assertEqual(server._jcc_worker["exits"], [])

    def test_08_launch_failure_does_not_spam_retry(self):
        def boom(*a, **kw):
            raise OSError("boom")
        orig_popen = server.subprocess.Popen
        server.subprocess.Popen = boom
        try:
            server._launch_worker()
        finally:
            server.subprocess.Popen = orig_popen
        self.assertIsNone(server._jcc_worker["p"])
        self.assertGreater(server._jcc_worker["next_try"], time.time() + 10.0)
        server._worker_guard_tick()
        self.assertEqual(len(self.procs), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
