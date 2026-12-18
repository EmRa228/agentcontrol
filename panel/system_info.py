"""Process-local single-flight cache for raw metrics only, never Flask responses."""
import copy
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError, wait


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

    def get_many(self,specs,timeout=1.5,default=None):
        now=time.time()
        results={}
        futures={}
        with self.lock:
            for key,(ttl,fn) in specs.items():
                timestamp,value=self.cache.get(key,(0,default))
                if now-max(timestamp,self.failed.get(key,0))<ttl:
                    results[key]=copy.deepcopy(value)
                    continue
                future=self.pending.get(key)
                if future is None:
                    future=self.pool.submit(fn)
                    self.pending[key]=future
                    future.add_done_callback(lambda f,k=key:self._finish(k,f))
                futures[key]=future
                if timestamp:
                    results[key]=copy.deepcopy(value)
        if futures:
            wait(set(futures.values()),timeout=timeout)
            with self.lock:
                for key,future in futures.items():
                    if key in results:
                        continue
                    if not future.done():
                        results[key]=copy.deepcopy(default)
                        continue
                    try:
                        results[key]=copy.deepcopy(future.result())
                    except Exception:
                        results[key]=copy.deepcopy(default)
        return results

    def invalidate_prefix(self,prefix):
        with self.lock:
            for mapping in (self.cache,self.pending,self.failed):
                for key in [k for k in mapping if k.startswith(prefix)]:
                    mapping.pop(key,None)

    def metadata(self):
        with self.lock:
            return {key:{'sampled_at':self.cache.get(key,(None,))[0],'stale':key in self.failed or key in self.pending}
                    for key in self.cache.keys()|self.pending.keys()|self.failed.keys() if not key.startswith('ready:')}

samples=Samples()
