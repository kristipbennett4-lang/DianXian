"""Local acceptance for copy-on-write, safe handoff and file reveal. No real project."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from artifacts import Artifacts
from data import SourceUnavailable
from execution_files import Snapshot


class Files(unittest.TestCase):
    def setUp(self):
        d=TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.base=Path(d.name).resolve()
        self.root=self.base/'中文 项目'
        self.root.mkdir()
        (self.root/'已有').mkdir()
        self.file=self.root/'已有'/'原稿.txt'
        self.file.write_text('old')
        self.file.chmod(0o640)
        self.id=str(uuid4())
        self.result=self.base/'点线执行结果'/self.id

    def new(self):
        s=Snapshot(self.root,self.base/str(uuid4()),lambda:None)
        s.create()
        return s

    def test_independent(self):
        left,right=self.new(),self.new()
        left_file=left.work/'已有/原稿.txt'
        left_file.write_text('B')
        left_file.chmod(0o755)
        self.assertNotEqual(left_file.stat().st_ino,self.file.stat().st_ino)
        self.assertEqual((right.work/'已有/原稿.txt').read_text(),'old')
        for snap in (left,right):
            (snap.work/'导出').mkdir()
        (left.work/'导出/B').write_text('B')
        (right.work/'导出/C').write_text('C')
        a,b=left.stage(self.result),right.stage(self.result.parent/'C')
        self.assertEqual(self.file.read_text(),'old')
        with ThreadPoolExecutor(max_workers=2) as workers:
            futures=[workers.submit(x.deliver,y) for x,y in ((left,a),(right,b))]
            for f in futures:
                f.result()
        self.assertEqual({p.name for p in (self.root/'导出').iterdir()},{'B','C'})
        self.assertEqual(self.file.read_text(),'B')
        self.assertEqual(self.file.stat().st_mode&0o777,0o640)
        self.assertEqual((self.result/'改动前/已有/原稿.txt').read_text(),'old')
        self.assertEqual(a,json.loads((self.result/'写入记录.json').read_text()))
        self.assertEqual(set(a['files']),set(a['applied']))

    def test_invalidate_whole_set(self):
        for change in ('edit','create'):
            with self.subTest(change=change):
                s=self.new()
                (s.work/'another.txt').write_text('another')
                (s.work/'已有/原稿.txt').write_text('mine')
                (s.work/'z.txt').write_text('z')
                if change=='edit':
                    self.file.write_text('editor')
                else:
                    (self.root/'z.txt').write_text('editor')
                r=s.stage(self.result/change)
                s.deliver(r)
                self.assertEqual(r['conflicts'],['已有/原稿.txt' if change=='edit' else 'z.txt'])
                self.assertEqual(r['applied'],[])
                self.assertFalse((self.root/'another.txt').exists())
                self.assertEqual(self.file.read_text(),'editor')

    def test_links_hidden_and_deletion(self):
        for name in ('.git','.codex','.settings','Something.app','__pycache__'):
            (self.root/name).mkdir()
        for name in ('.env','auth.json','example.key','id_rsa'):
            (self.root/name).write_text('private')
        (self.root/'alias').symlink_to(self.file)
        os.link(self.root/'auth.json',self.root/'auth-copy')
        s=self.new()
        self.assertEqual(os.listdir(s.work),['已有'])
        (s.work/'已有/原稿.txt').unlink()
        (s.work/'extra').write_text('extra')
        (s.work/'link').symlink_to(self.file)
        (s.work/'.env').write_text('changed')
        r=s.stage(self.result)
        s.deliver(r)
        self.assertEqual(set(r['skipped']),{'link','.env'})
        self.assertEqual(r['removed'],['已有/原稿.txt'])
        self.assertEqual(self.file.read_text(),'old')
        self.assertFalse((self.root/'extra').exists())
        self.assertEqual((self.result/'分支结果/extra').read_text(),'extra')
        self.assertFalse((self.result/'分支结果/link').is_symlink())

    def test_ancestor_changed(self):
        for mode in ('removed','symlink','replaced'):
            with self.subTest(mode=mode):
                s=self.new()
                (s.work/'已有/新目录').mkdir()
                (s.work/'已有/新目录/a').write_text('a')
                (s.work/'another').write_text('b')
                r=s.stage(self.result/mode)
                current,external=self.root/'已有',self.base/'external'
                current.rename(external)
                if mode=='symlink':
                    current.symlink_to(external)
                if mode=='replaced':
                    current.mkdir()
                s.deliver(r)
                self.assertEqual(r['conflicts'],['已有/新目录/a'])
                self.assertFalse((self.root/'another').exists())
                self.assertFalse((external/'新目录').exists())
                if mode=='symlink':
                    current.unlink()
                if mode=='replaced':
                    current.rmdir()
                external.rename(current)

    def test_root_changed(self):
        s=self.new()
        (s.work/'a').write_text('ok')
        r=s.stage(self.result)
        self.root.rename(self.base/'old')
        self.root.mkdir()
        with self.assertRaises(ValueError):
            s.deliver(r)
        self.assertFalse((self.root/'a').exists())

    def test_private_store(self):
        s=self.new()
        (s.work/'new').write_text('new')
        self.result.parent.symlink_to(self.root)
        with self.assertRaises(ValueError):
            s.stage(self.result)
        self.assertFalse((self.root/self.id).exists())
        self.result.parent.unlink()
        r=s.stage(self.result)
        item=dict(id=self.id,execution=dict(r))
        broker=Artifacts(None)
        broker.decorate_execution({'items':[item]},self.base)
        token=item['execution']['saved']['id']
        path=Path(broker.lookup(token)['path'])
        self.assertEqual(path.read_text(),'new')
        path.unlink()
        path.symlink_to(self.file)
        with self.assertRaises(SourceUnavailable):
            broker.lookup(token)
        item=dict(id=self.id,execution=dict(r,files=['../../已有/原稿.txt',str(self.file),'new']))
        broker.decorate_execution({'items':[item]},self.base)
        self.assertNotIn('saved',item['execution'])
        self.assertFalse(item['execution'].get('before'))

    def test_moved_output(self):
        s=self.new()
        (s.work/'a').write_text('ok')
        r=s.stage(self.result)
        saved=self.result/'分支结果/a'
        saved.unlink()
        saved.symlink_to(self.file)
        s.deliver(r)
        self.assertEqual(r['conflicts'],['a'])
        self.assertFalse((self.root/'a').exists())


if __name__=='__main__':
    unittest.main(verbosity=2)
