import tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import app
from panel.diskstats import read_io_ticks, busy_percent

class DiskStatsTests(unittest.TestCase):
    def test_partitions_and_stacked_devices_not_summed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);sysb=root/'sys';sysb.mkdir()
            for d in ['sda','dm-0','nvme0n1','loop0']:(sysb/d).mkdir()
            proc=root/'diskstats'
            lines=[]
            for name,ms in [('sda',9000),('sda1',9000),('sda2',9000),('dm-0',9000),('nvme0n1',6000),('loop0',1000)]:
                lines.append(f' 1 0 {name} 0 0 0 0 0 0 0 0 0 {ms} 0')
            proc.write_text('\n'.join(lines))
            assert read_io_ticks(proc,sysb)=={'sda':9000,'nvme0n1':6000}
            assert busy_percent({'sda':1000,'nvme0n1':0},{'sda':3000,'nvme0n1':0},10)==20.0
    def test_counter_reset_and_missing_devices_safe(self):
        self.assertIsNone(busy_percent({'sda':9000},{'sda':100},1))
        self.assertIsNone(busy_percent({'sda':100},{'nvme0n1':500},1))
        self.assertIsNone(busy_percent(None,{'sda':100},1))
        self.assertEqual(busy_percent({'sda':0},{'sda':2000},1),100.0)
    def test_app_cache_uses_peak_and_monotonic(self):
        saved=dict(app._DISK_IO_CACHE)
        try:
            app._DISK_IO_CACHE.update({'devices':None,'at':0.0})
            with patch('panel.diskstats.read_io_ticks',side_effect=[{'sda':0,'nvme0n1':0},{'sda':500,'nvme0n1':200}]),patch('app.time.monotonic',side_effect=[10.0,11.0]):
                self.assertIsNone(app.disk_io_stats()['busy_percent'])
                self.assertEqual(app.disk_io_stats()['busy_percent'],50.0)
        finally:
            app._DISK_IO_CACHE.clear();app._DISK_IO_CACHE.update(saved)
