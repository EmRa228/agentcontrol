"""Process-local single-flight cache for raw metrics only, never Flask responses."""
import copy
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError


class Samples:
    def __init__(self):
        self.pool=ThreadPoolExecutor(6,thread_name_prefix='samples')
        self.lock=threading.RLock()
        self.cache={}
        self.pending={}
        self.failed={}

    def invalidate(self,key):
        with self.lock:
            self.cache.pop(key,None)
            self.pending.pop(key,None)
            self.failed.pop(key,None)

    def _finish(self,key,future):
        with self.lock:
            if self.pending.get(key) is not future:return
            self.pending.pop(key)
            try:value=future.result()
            except Exception:
                self.failed[key]=time.time();return
            self.cache[key]=(time.time(),value)
            self.failed.pop(key,None)

    def get(self,key,ttl,fn,timeout=2,default=None):
        with self.lock:
            timestamp,value=self.cache.get(key,(0,default))
            if time.time()-max(timestamp,self.failed.get(key,0))<ttl:return copy.deepcopy(value)
            if key not in self.pending:
                future=self.pool.submit(fn)
                self.pending[key]=future
                future.add_done_callback(lambda f:self._finish(key,f))
            else:future=self.pending[key]
            if timestamp:return copy.deepcopy(value)
        try:return copy.deepcopy(future.result(timeout))
        except Exception:return default

    def metadata(self):
        with self.lock:
            return {key:{'sampled_at':self.cache.get(key,(None,))[0],'stale':key in self.failed or key in self.pending}
                    for key in self.cache.keys()|self.pending.keys()|self.failed.keys() if not key.startswith('ready:')}

samples=Samples()
