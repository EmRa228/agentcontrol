import unittest

from panel.cpu import CpuPressure


class CpuPressureTests(unittest.TestCase):
    def test_uses_minute_window_instead_of_instantaneous_spike(self):
        now = [0.0]
        counters = [(0, 0)]

        def read():
            return counters[0]

        pressure = CpuPressure(read, lambda: now[0])
        self.assertIsNone(pressure.sample())

        # 0-30s: total +3000, idle +2400 => 20% busy (but only 30s history)
        now[0] = 30.0
        counters[0] = (3000, 2400)
        self.assertEqual(pressure.sample(), 20.0)

        # 30-60s: sudden 100% burst adds +3000 total and 0 idle.
        now[0] = 60.0
        counters[0] = (6000, 2400)
        # The selected sample is the one near 60s old (t=0), not the 30s burst.
        self.assertEqual(pressure.sample(), 60.0)

    def test_counter_reset_clears_history(self):
        now = [0.0]
        counters = [(0, 0)]
        pressure = CpuPressure(lambda: counters[0], lambda: now[0])
        self.assertIsNone(pressure.sample())
        now[0] = 60.0
        counters[0] = (6000, 3000)
        self.assertEqual(pressure.sample(), 50.0)
        now[0] = 70.0
        counters[0] = (10, 5)
        pressure.sample()
        self.assertIsNone(pressure.sample())


if __name__ == "__main__":
    unittest.main()
