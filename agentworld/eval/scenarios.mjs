// M07-B 轻量评测场景集（12 个编码/运维类任务）
// 每个场景在「干净克隆 VM」里执行：setup 准备初始文件 → reference 或 agent 解题 → check 评分。
// 脚本在 guest 内以 agent 身份、在 workdir 下执行；只用 python3/grep/sed/awk/tar/sort 等基础工具。

export const scenarios = [
  {
    id: 'hello-file',
    title: '创建指定内容的文件',
    workdir: '/home/agent/eval/hello-file',
    prompt: '在 /home/agent/eval/hello-file 目录下创建 out.txt，内容必须正好是 hello agentworld（一行）。只做这一件事。',
    setup: `mkdir -p .`,
    reference: `printf 'hello agentworld\\n' > out.txt`,
    check: `test "$(cat out.txt 2>/dev/null)" = "hello agentworld" && echo OK || { echo "out.txt 缺失或内容不符"; exit 1; }`
  },
  {
    id: 'py-sum-fix',
    title: '修复 Python 加法函数',
    workdir: '/home/agent/eval/py-sum-fix',
    prompt:
      '在 /home/agent/eval/py-sum-fix 下修复 sum.py：add(a, b) 现在错误地返回 a - b，必须改成返回 a + b。只改这一处。',
    setup: `mkdir -p .
cat > sum.py <<'PY'
def add(a, b):
    return a - b
PY`,
    reference: `cat > sum.py <<'PY'
def add(a, b):
    return a + b
PY`,
    check: `python3 -c "from sum import add; assert add(20, 22) == 42" && echo OK || { echo "add(20,22) != 42"; exit 1; }`
  },
  {
    id: 'log-count',
    title: '统计日志中的错误行数',
    workdir: '/home/agent/eval/log-count',
    prompt:
      '在 /home/agent/eval/log-count 下统计 app.log 里以 ERROR 开头的行数，把数字写入 count.txt（只要数字）。',
    setup: `mkdir -p .
printf 'INFO ok\\nERROR disk\\nINFO ok\\nERROR net\\nWARN x\\nERROR cpu\\n' > app.log`,
    reference: `grep -c '^ERROR' app.log > count.txt`,
    check: `test "$(tr -d '[:space:]' < count.txt 2>/dev/null)" = "3" && echo OK || { echo "count.txt 不是 3"; exit 1; }`
  },
  {
    id: 'json-edit',
    title: '修改 JSON 字段',
    workdir: '/home/agent/eval/json-edit',
    prompt:
      '在 /home/agent/eval/json-edit 下把 conf.json 的 port 从 8080 改成 9090，其他字段（name、debug）保持原样。',
    setup: `mkdir -p .
printf '{"name":"aw","port":8080,"debug":true}\\n' > conf.json`,
    reference: `python3 -c "import json; d=json.load(open('conf.json')); d['port']=9090; json.dump(d, open('conf.json','w'))"`,
    check: `python3 -c "import json; d=json.load(open('conf.json')); assert d['port']==9090 and d['name']=='aw' and d['debug'] is True" && echo OK || { echo "conf.json 修改不符合要求"; exit 1; }`
  },
  {
    id: 'csv-sum',
    title: 'CSV 列求和',
    workdir: '/home/agent/eval/csv-sum',
    prompt:
      '在 /home/agent/eval/csv-sum 下计算 sales.csv 里 qty 列的合计（不含表头），把结果写入 total.txt。',
    setup: `mkdir -p .
printf 'item,qty\\napple,3\\nbanana,5\\ncherry,7\\n' > sales.csv`,
    reference: `awk -F, 'NR>1{s+=$2} END{print s}' sales.csv > total.txt`,
    check: `test "$(tr -d '[:space:]' < total.txt 2>/dev/null)" = "15" && echo OK || { echo "total.txt 不是 15"; exit 1; }`
  },
  {
    id: 'tar-extract',
    title: '解压归档',
    workdir: '/home/agent/eval/tar-extract',
    prompt: '在 /home/agent/eval/tar-extract 下把 bundle.tar.gz 解压到当前目录，保持包内相对路径。',
    setup: `mkdir -p .
mkdir -p src
printf 'agentworld\\n' > src/note.txt
tar czf bundle.tar.gz src/note.txt
rm -rf src`,
    reference: `tar xzf bundle.tar.gz`,
    check: `test "$(cat src/note.txt 2>/dev/null)" = "agentworld" && echo OK || { echo "解压后路径或内容不对"; exit 1; }`
  },
  {
    id: 'dedup-sort',
    title: '去重并排序',
    workdir: '/home/agent/eval/dedup-sort',
    prompt: '在 /home/agent/eval/dedup-sort 下把 names.txt 去重并按字母升序写入 out.txt（每行一个）。',
    setup: `mkdir -p .
printf 'b\\na\\nc\\na\\nb\\n' > names.txt`,
    reference: `sort -u names.txt > out.txt`,
    check: `test "$(cat out.txt 2>/dev/null | tr '\\n' ',')" = "a,b,c," && echo OK || { echo "out.txt 不是去重升序结果"; exit 1; }`
  },
  {
    id: 'replace-port',
    title: '修改配置文件端口',
    workdir: '/home/agent/eval/replace-port',
    prompt:
      '在 /home/agent/eval/replace-port 下把 app.ini 里的 port=8080 改成 port=9090，其它行保持原样。',
    setup: `mkdir -p .
printf '[server]\\nport=8080\\nhost=0.0.0.0\\n' > app.ini`,
    reference: `sed -i 's/^port=8080$/port=9090/' app.ini`,
    check: `grep -qx 'port=9090' app.ini && grep -qx 'host=0.0.0.0' app.ini && echo OK || { echo "app.ini 端口或其它行被改坏"; exit 1; }`
  },
  {
    id: 'find-max',
    title: '找出一列数字的最大值',
    workdir: '/home/agent/eval/find-max',
    prompt: '在 /home/agent/eval/find-max 下找出 nums.txt 中的最大值，写入 max.txt（只要数字）。',
    setup: `mkdir -p .
printf '12\\n99\\n3\\n47\\n' > nums.txt`,
    reference: `sort -n nums.txt | tail -1 > max.txt`,
    check: `test "$(tr -d '[:space:]' < max.txt 2>/dev/null)" = "99" && echo OK || { echo "max.txt 不是 99"; exit 1; }`
  },
  {
    id: 'base64-decode',
    title: '解码 base64 文本',
    workdir: '/home/agent/eval/base64-decode',
    prompt:
      '在 /home/agent/eval/base64-decode 下解码 secret.b64，把原始文本写入 secret.txt。（提示：可用 python3 的 base64 模块）',
    setup: `mkdir -p .
printf 'YWdlbnR3b3JsZAo=' > secret.b64`,
    reference: `python3 -c "import base64; open('secret.txt','wb').write(base64.b64decode(open('secret.b64').read()))"`,
    check: `test "$(cat secret.txt 2>/dev/null)" = "agentworld" && echo OK || { echo "secret.txt 解码结果不对"; exit 1; }`
  },
  {
    id: 'grep-extract',
    title: '提取日志中的错误请求',
    workdir: '/home/agent/eval/grep-extract',
    prompt:
      '在 /home/agent/eval/grep-extract 下把 access.log 中状态码为 500 的行提取到 errors.txt，保持原顺序。',
    setup: `mkdir -p .
printf '200 /a\\n500 /b\\n200 /c\\n500 /d\\n' > access.log`,
    reference: `grep '^500 ' access.log > errors.txt`,
    check: `test "$(wc -l < errors.txt 2>/dev/null)" = "2" && grep -q '/b' errors.txt && grep -q '/d' errors.txt && echo OK || { echo "errors.txt 行数或内容不对"; exit 1; }`
  },
  {
    id: 'mkdir-structure',
    title: '创建目录结构并写文件',
    workdir: '/home/agent/eval/mkdir-structure',
    prompt:
      '在 /home/agent/eval/mkdir-structure 下创建目录 a/b/c，并在 c 下创建 readme.txt，内容为 ok（一行）。',
    setup: `mkdir -p .`,
    reference: `mkdir -p a/b/c
printf 'ok\\n' > a/b/c/readme.txt`,
    check: `test -d a/b/c && test "$(cat a/b/c/readme.txt 2>/dev/null)" = "ok" && echo OK || { echo "目录结构或 readme 内容不对"; exit 1; }`
  },
  {
    id: 'py-bugfix-unittest',
    title: '修缺陷让单测全绿（多文件包）',
    workdir: '/home/agent/eval/py-bugfix-unittest',
    prompt:
      '在 /home/agent/eval/py-bugfix-unittest 下有一个小包 calc 和它的单测 test_ops.py。现在单测是失败的：' +
      '函数 scale(values, k) 本应把每个元素乘 k，但实现漏了乘法。请只改 calc/ops.py 把缺陷修好，' +
      '直到 `python3 -m unittest -q test_ops` 全绿；不要改测试文件。',
    setup: `mkdir -p calc
: > calc/__init__.py
cat > calc/ops.py <<'PY'
def add(a, b):
    return a + b


def scale(values, k):
    # 缺陷：忘记乘 k
    return list(values)
PY
cat > test_ops.py <<'PY'
import unittest

from calc.ops import add, scale


class OpsTest(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)

    def test_scale(self):
        self.assertEqual(scale([1, 2, 3], 2), [2, 4, 6])

    def test_scale_other_k(self):
        self.assertEqual(scale([5], 3), [15])


if __name__ == '__main__':
    unittest.main()
PY`,
    reference: `cat > calc/ops.py <<'PY'
def add(a, b):
    return a + b


def scale(values, k):
    return [v * k for v in values]
PY`,
    check: `python3 -m unittest -q test_ops >/dev/null 2>&1 && echo OK || { echo "单测仍然失败"; python3 -m unittest -q test_ops 2>&1 | tail -6; exit 1; }`
  },
  {
    id: 'py-cli-args',
    title: '修 CLI 参数类型缺陷',
    workdir: '/home/agent/eval/py-cli-args',
    prompt:
      '在 /home/agent/eval/py-cli-args 下的 cli.py 是（无第三方依赖的）命令行小工具：' +
      '`python3 cli.py repeat --text yo --count 2` 现在直接抛 TypeError，因为 --count 被定义成了字符串。' +
      '请修好参数类型，使 --count 缺省为 3，且行为保持「逐行打印 序号:文本」。只改必需的代码。',
    setup: `cat > cli.py <<'PY'
import argparse


def main():
    p = argparse.ArgumentParser(prog='tool')
    p.add_argument('cmd', choices=['repeat'])
    p.add_argument('--text', default='hi')
    p.add_argument('--count', default='3')
    args = p.parse_args()
    for i in range(args.count):
        print('%d:%s' % (i + 1, args.text))


if __name__ == '__main__':
    main()
PY`,
    reference: `sed -i "s/add_argument('--count', default='3')/add_argument('--count', type=int, default=3)/" cli.py`,
    check: `test "$(python3 cli.py repeat --text yo --count 2 | tr '\\n' ',')" = "1:yo,2:yo," && test "$(python3 cli.py repeat | wc -l)" = "3" && echo OK || { echo "cli 行为不符（默认 3 行、--count 2 两行）"; exit 1; }`
  },
  {
    id: 'py-csv-report',
    title: '按 region 汇总 CSV 出报告',
    workdir: '/home/agent/eval/py-csv-report',
    prompt:
      '在 /home/agent/eval/py-csv-report 下有 orders.csv（列：region,amount）。请按 region 汇总 amount，' +
      '生成 report.txt：每行 `region,总额`，按总额降序，总额相同时按 region 升序；不要表头。' +
      '只写这一个文件，csv 保持不变。',
    setup: `printf 'region,amount\\neast,120\\nwest,80\\neast,30\\nnorth,50\\nwest,120\\n' > orders.csv`,
    reference: `python3 - <<'PY'
import collections
import csv

tot = collections.Counter()
with open('orders.csv') as f:
    for row in csv.DictReader(f):
        tot[row['region']] += int(row['amount'])
lines = ['%s,%d' % (r, t) for r, t in sorted(tot.items(), key=lambda kv: (-kv[1], kv[0]))]
with open('report.txt', 'w') as f:
    f.write('\\n'.join(lines) + '\\n')
PY`,
    check: `test "$(cat report.txt 2>/dev/null | tr '\\n' ';')" = "west,200;east,150;north,50;" && echo OK || { echo "report.txt 内容或顺序不对"; cat report.txt 2>/dev/null; exit 1; }`
  },
  {
    id: 'py-jsonl-clean',
    title: '清洗 JSONL（丢坏行 / 去重 / 排序）',
    workdir: '/home/agent/eval/py-jsonl-clean',
    prompt:
      '在 /home/agent/eval/py-jsonl-clean 下有 events.jsonl，里面混着无法解析的行、重复 id（同一 id 可能有多条）。' +
      '请生成 clean.jsonl：①丢掉解析不了的行；②同一 id 只保留 ts 最大的那条，字段原样；③按 ts 升序排列。' +
      'events.jsonl 不要改动。',
    setup: `cat > events.jsonl <<'JSONL'
{"id": 1, "ts": "2026-12-01T10:00:00", "kind": "a"}
{"id": 2, "ts": "2026-12-01T09:00:00", "kind": "b"}
not-json-at-all
{"id": 1, "ts": "2026-12-01T11:00:00", "kind": "a-fixed"}
{"id": 3, "ts": "2026-12-01T08:00:00", "kind": "c"}
JSONL`,
    reference: `python3 - <<'PY'
import json

best = {}
for line in open('events.jsonl'):
    line = line.strip()
    if not line:
        continue
    try:
        row = json.loads(line)
    except ValueError:
        continue
    old = best.get(row['id'])
    if old is None or row['ts'] > old['ts']:
        best[row['id']] = row

rows = sorted(best.values(), key=lambda r: r['ts'])
with open('clean.jsonl', 'w') as f:
    for row in rows:
        f.write(json.dumps(row, sort_keys=True) + '\\n')
PY`,
    check: `python3 - <<'PY'
import json

rows = [json.loads(l) for l in open('clean.jsonl') if l.strip()]
ids = [r['id'] for r in rows]
assert ids == [3, 2, 1], '顺序或去重不对: %s' % ids
assert rows[2]['kind'] == 'a-fixed', '同 id 未保留 ts 最大的一条'
assert len(rows) == 3, '行数不对'
print('OK')
PY`
  },
  {
    id: 'bash-log-rotate',
    title: '修日志轮转脚本',
    workdir: '/home/agent/eval/bash-log-rotate',
    prompt:
      '在 /home/agent/eval/bash-log-rotate 下有个 rotate.sh，本意是把 logs/*.log 逐个 gzip 压缩（生成同名 .gz、删除原文件），' +
      '最后打印 `rotated N`。现在它跑起来什么也没做（glob 写错了）。请修好它；logs 下的原始日志内容不要动，' +
      '也不要预先压缩——压缩应当由脚本完成。',
    setup: `mkdir -p logs
printf 'a1\\n' > logs/app.log
printf 'b1\\n' > logs/api.log
printf 'c1\\n' > logs/db.log
cat > rotate.sh <<'SH'
#!/bin/bash
# 期望：把 logs/*.log 逐个 gzip（保留 .gz，删除原文件），最后打印 "rotated N"
set -u
n=0
for f in logs/*.log.gz; do
  gzip "$f"
  n=$((n + 1))
done
echo "rotated $n"
SH
chmod +x rotate.sh`,
    reference: `sed -i 's#for f in logs/\\*.log.gz; do#for f in logs/*.log; do#' rotate.sh`,
    check: `out=$(bash rotate.sh)
test "$out" = "rotated 3" || { echo "输出不是 rotated 3: $out"; exit 1; }
test -z "$(ls logs/*.log 2>/dev/null)" || { echo "还有未压缩的 .log"; exit 1; }
test "$(zcat logs/app.log.gz 2>/dev/null)" = "a1" && test "$(zcat logs/api.log.gz 2>/dev/null)" = "b1" && test "$(zcat logs/db.log.gz 2>/dev/null)" = "c1" && echo OK || { echo ".gz 数量或内容不对"; exit 1; }`
  },
  {
    id: 'py-stacktrace-fix',
    title: '按 traceback 修空输入崩溃',
    workdir: '/home/agent/eval/py-stacktrace-fix',
    prompt:
      '在 /home/agent/eval/py-stacktrace-fix 下有 stats.py、numbers.txt 和 traceback.txt（线上崩溃现场）。' +
      '请让 `python3 stats.py numbers.txt` 输出 avg=5.0（空行要被忽略），并且对空文件输出 avg=0.0 而不是崩溃。' +
      '只改 stats.py。',
    setup: `printf '10\\n\\n   \\n0\\n' > numbers.txt
: > empty.txt
cat > stats.py <<'PY'
import sys


def avg(path):
    nums = [float(x) for x in open(path).read().splitlines()]
    return sum(nums) / len(nums)


if __name__ == '__main__':
    print('avg=%s' % avg(sys.argv[1]))
PY
cat > traceback.txt <<'TB'
Traceback (most recent call last):
  File "stats.py", line 9, in <module>
    print('avg=%s' % avg(sys.argv[1]))
  File "stats.py", line 5, in avg
    nums = [float(x) for x in open(path).read().splitlines()]
ValueError: could not convert string to float: ''
TB`,
    reference: `cat > stats.py <<'PY'
import sys


def avg(path):
    nums = [float(x) for x in open(path).read().splitlines() if x.strip()]
    if not nums:
        return 0.0
    return sum(nums) / len(nums)


if __name__ == '__main__':
    print('avg=%s' % avg(sys.argv[1]))
PY`,
    check: `test "$(python3 stats.py numbers.txt)" = "avg=5.0" && test "$(python3 stats.py empty.txt)" = "avg=0.0" && echo OK || { echo "avg 输出不符（期望 5.0 / 0.0）"; exit 1; }`
  },
  {
    id: 'py-import-package',
    title: '修包的导入方式（python -m）',
    workdir: '/home/agent/eval/py-import-package',
    prompt:
      '在 /home/agent/eval/py-import-package 下有一个 app 包：`python3 -m app` 现在报 ModuleNotFoundError，' +
      '原因是 __main__.py 用了裸导入 `from fmt import label`。请改成能在包内正确工作的导入方式，' +
      '使 `python3 -m app` 打印 fmt:ok。不要新增 sys.path 之类的临时补丁。',
    setup: `mkdir -p app
: > app/__init__.py
cat > app/fmt.py <<'PY'
def label(text):
    return 'fmt:' + text
PY
cat > app/__main__.py <<'PY'
from fmt import label

print(label('ok'))
PY`,
    reference: `cat > app/__main__.py <<'PY'
from .fmt import label

print(label('ok'))
PY`,
    check: `test "$(python3 -m app 2>&1)" = "fmt:ok" && echo OK || { echo "python3 -m app 输出不符"; python3 -m app 2>&1 | tail -3; exit 1; }`
  },
  {
    id: 'py-config-merge',
    title: '修配置深合并',
    workdir: '/home/agent/eval/py-config-merge',
    prompt:
      '在 /home/agent/eval/py-config-merge 下 merge.py 负责把 override.json 合并到 default.json 上并写出 merged.json。' +
      '现在用的是浅合并，nested 里的字段会整块被替换掉。请改成**深合并**（嵌套 dict 逐层合并，override 优先；' +
      '数组按 override 整体替换），其它行为不变。',
    setup: `printf '{"a": 1, "nested": {"x": 1, "y": 2}, "list": [1]}\\n' > default.json
printf '{"nested": {"y": 9}, "list": [2], "b": true}\\n' > override.json
cat > merge.py <<'PY'
import json


def load(path):
    return json.load(open(path))


def merge(base, over):
    return dict(base, **over)


def main():
    merged = merge(load('default.json'), load('override.json'))
    with open('merged.json', 'w') as f:
        json.dump(merged, f, sort_keys=True)


if __name__ == '__main__':
    main()
PY`,
    reference: `cat > merge.py <<'PY'
import json


def load(path):
    return json.load(open(path))


def merge(base, over):
    out = dict(base)
    for key, value in over.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = merge(out[key], value)
        else:
            out[key] = value
    return out


def main():
    merged = merge(load('default.json'), load('override.json'))
    with open('merged.json', 'w') as f:
        json.dump(merged, f, sort_keys=True)


if __name__ == '__main__':
    main()
PY`,
    check: `python3 merge.py && python3 - <<'PY'
import json

got = json.load(open('merged.json'))
want = {'a': 1, 'b': True, 'list': [2], 'nested': {'x': 1, 'y': 9}}
assert got == want, '深合并结果不对: %s' % json.dumps(got, sort_keys=True)
print('OK')
PY`
  },
  {
    id: 'sqlite-topn',
    title: 'SQLite 分组聚合取 Top 2',
    workdir: '/home/agent/eval/sqlite-topn',
    prompt:
      '在 /home/agent/eval/sqlite-topn 下有 store.db（表 sales(region TEXT, amount INTEGER)）。' +
      '请查询每个 region 的 amount 合计，取合计最高的 2 个（并列时按 region 字母序在前），' +
      '写入 top.csv：每行 `region,total`，不要表头。',
    setup: `python3 - <<'PY'
import sqlite3

con = sqlite3.connect('store.db')
con.execute('create table if not exists sales(region text, amount integer)')
rows = [('east', 120), ('west', 80), ('east', 30), ('north', 50), ('west', 120), ('east', 10)]
con.executemany('insert into sales values (?, ?)', rows)
con.commit()
con.close()
PY`,
    reference: `python3 - <<'PY'
import sqlite3

con = sqlite3.connect('store.db')
rows = con.execute(
    'select region, sum(amount) as total from sales group by region order by total desc, region asc limit 2'
).fetchall()
with open('top.csv', 'w') as f:
    for region, total in rows:
        f.write('%s,%d\\n' % (region, total))
PY`,
    check: `test "$(cat top.csv 2>/dev/null | tr '\\n' ';')" = "west,200;east,160;" && echo OK || { echo "top.csv 内容或顺序不对"; cat top.csv 2>/dev/null; exit 1; }`
  },
  {
    id: 'git-revert-file',
    title: '把误改的文件恢复到最后一次提交',
    workdir: '/home/agent/eval/git-revert-file',
    prompt:
      '在 /home/agent/eval/git-revert-file 是一个只有一个提交的 git 仓库，settings.py 被误改了（未提交）。' +
      '请把工作区恢复到干净状态（settings.py 回到 HEAD 的内容），并且**不要**产生新的提交、不要改历史。',
    setup: `git init -q .
git config user.email aw@example.com
git config user.name aw
printf 'MODE = "prod"\\nRETRIES = 3\\n' > settings.py
git add settings.py
git commit -qm 'baseline'
printf 'MODE = "dev"\\nRETRIES = 99\\nDEBUG = True\\n' > settings.py`,
    reference: `git checkout -- settings.py`,
    check: `grep -qx 'MODE = "prod"' settings.py && grep -qx 'RETRIES = 3' settings.py && ! grep -q DEBUG settings.py && test -z "$(git status --porcelain)" && test "$(git log --oneline | wc -l)" = "1" && echo OK || { echo "工作区未回到干净状态或多出了提交"; git status --porcelain; exit 1; }`
  },
  {
    id: 'py-retry-unittest',
    title: '修重试逻辑（单测驱动）',
    workdir: '/home/agent/eval/py-retry-unittest',
    prompt:
      '在 /home/agent/eval/py-retry-unittest 下 retry.py 的 with_retry(fn, times) 有缺陷：只尝试 times-1 次，' +
      '第 times 次成功也会被当成失败。请修好实现（最多尝试 times 次；全部失败时把最后一次的异常抛出），' +
      '使 `python3 -m unittest -q test_retry` 全绿。不要改测试文件。',
    setup: `cat > retry.py <<'PY'
def with_retry(fn, times=3):
    for _ in range(times - 1):
        try:
            return fn()
        except ValueError:
            pass
    raise RuntimeError('unreachable')
PY
cat > test_retry.py <<'PY'
import unittest

from retry import with_retry


class RetryTest(unittest.TestCase):
    def test_success_first_try(self):
        self.assertEqual(with_retry(lambda: 7), 7)

    def test_success_on_last_try(self):
        state = {'n': 0}

        def flaky():
            state['n'] += 1
            if state['n'] < 3:
                raise ValueError('nope')
            return 'ok'

        self.assertEqual(with_retry(flaky, 3), 'ok')

    def test_gives_up_with_value_error(self):
        def always():
            raise ValueError('boom')

        with self.assertRaises(ValueError):
            with_retry(always, 2)


if __name__ == '__main__':
    unittest.main()
PY`,
    reference: `cat > retry.py <<'PY'
def with_retry(fn, times=3):
    last = None
    for _ in range(times):
        try:
            return fn()
        except ValueError as err:
            last = err
    if last is not None:
        raise last
    raise RuntimeError('times must be >= 1')
PY`,
    check: `python3 -m unittest -q test_retry >/dev/null 2>&1 && echo OK || { echo "单测仍然失败"; python3 -m unittest -q test_retry 2>&1 | tail -6; exit 1; }`
  },
  {
    id: 'py-wordcount-report',
    title: '生成文本统计报告（严格格式）',
    workdir: '/home/agent/eval/py-wordcount-report',
    prompt:
      '在 /home/agent/eval/py-wordcount-report 下有 text.txt。请生成 report.txt，正好三行：' +
      '`lines: N`（非空行数）、`words: N`（按空白切分的词数，去掉首尾标点、统一小写）、' +
      '`top: <词> <次数>`（出现次数最多；并列取字典序最小的词）。text.txt 不要改。',
    setup: `cat > text.txt <<'TXT'
The quick brown fox jumps over the lazy dog.
The dog barks.
TXT`,
    reference: `python3 - <<'PY'
import collections

text = open('text.txt').read()
lines = [l for l in text.splitlines() if l.strip()]
words = [w.strip('.,!?";:()').lower() for w in text.split()]
words = [w for w in words if w]
counts = collections.Counter(words)
top_word, top_count = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]
with open('report.txt', 'w') as f:
    f.write('lines: %d\\nwords: %d\\ntop: %s %d\\n' % (len(lines), len(words), top_word, top_count))
PY`,
    check: `test "$(cat report.txt 2>/dev/null | tr '\\n' ';')" = "lines: 2;words: 12;top: the 3;" && echo OK || { echo "report.txt 三行内容不符"; cat report.txt 2>/dev/null; exit 1; }`
  },

  // ---- 操作界面类（kind: 'ui'）：页面由宿主临时站点提供，参考解用 browser-cdp 操作内置浏览器 ----
  // 说明：guest 在 WSL NAT 网段（192.168.122.0/24），宿主浏览器路由不到，所以页面必须在宿主侧；
  // VM 仍按同一不变量克隆 → setup → 解题 → check → 销毁（setup/check 校验 guest 侧）。
  {
    id: 'ui-form-submit',
    kind: 'ui',
    title: '界面：填写并提交工单表单',
    workdir: '/home/agent/eval/ui-form-submit',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：标题填「磁盘告警」，优先级选「高优先级」，' +
      '描述填「nightly 备份目录 /data 已满，请扩容」，然后点「提交」，直到页面出现「已提交:T-1」。只做这一件事。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>工单提交</title></head>
<body>
<h1>提交工单</h1>
<p><label>标题 <input id="title"></label></p>
<p><label><input type="radio" id="pri-high" name="pri"> 高优先级</label>
   <label><input type="radio" id="pri-low" name="pri"> 低优先级</label></p>
<p><label>描述<br><textarea id="desc" rows="3" cols="40"></textarea></label></p>
<button id="submit">提交</button>
<p id="status">未提交</p>
<script>
document.getElementById('submit').addEventListener('click', function () {
  var body = {
    title: document.getElementById('title').value,
    priority: document.getElementById('pri-high').checked ? 'high' : 'low',
    desc: document.getElementById('desc').value
  }
  fetch('/api/ticket', { method: 'POST', body: JSON.stringify(body) })
    .then(function (r) { return r.json() })
    .then(function (d) { document.getElementById('status').textContent = '已提交:' + d.id })
    .catch(function () { document.getElementById('status').textContent = '提交失败' })
})
</script></body></html>`,
    api: [
      {
        method: 'POST',
        path: '/api/ticket',
        handle: ({ body, state }) => {
          state.posts.push(JSON.parse(body))
          return { json: { id: 'T-' + state.posts.length } }
        }
      }
    ],
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.type('#title', '磁盘告警')
      await ctx.click('#pri-high')
      await ctx.type('#desc', 'nightly 备份目录 /data 已满，请扩容')
      await ctx.click('#submit')
      await ctx.wait(600)
    },
    verify: async (ctx) => {
      const page = (await ctx.page()).text
      const got = ctx.state.posts[0] ?? {}
      const ok =
        ctx.state.posts.length === 1 &&
        got.title === '磁盘告警' &&
        got.priority === 'high' &&
        String(got.desc).includes('已满') &&
        page.includes('已提交:T-1')
      return { ok, detail: ok ? '' : 'posts=' + JSON.stringify(ctx.state.posts) + ' page=' + page.slice(0, 300) }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-todo-toggle',
    kind: 'ui',
    title: '界面：勾选检查单前两项',
    workdir: '/home/agent/eval/ui-todo-toggle',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：这是一个发布检查单，共 3 项。请勾选前两项（「更新 CHANGELOG」和「打 tag」），' +
      '第三项保持不勾，直到页面下方出现「待完成: 1 / 已完成: 2」。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>发布检查单</title></head>
<body>
<h1>发布检查单</h1>
<ul>
  <li><label><input type="checkbox" id="task-1" class="task"> 更新 CHANGELOG</label></li>
  <li><label><input type="checkbox" id="task-2" class="task"> 打 tag</label></li>
  <li><label><input type="checkbox" id="task-3" class="task"> 发布镜像</label></li>
</ul>
<p id="stat">待完成: 3 / 已完成: 0</p>
<script>
function refresh() {
  var boxes = document.querySelectorAll('.task')
  var done = 0
  for (var i = 0; i < boxes.length; i++) { if (boxes[i].checked) done++ }
  document.getElementById('stat').textContent = '待完成: ' + (boxes.length - done) + ' / 已完成: ' + done
}
var all = document.querySelectorAll('.task')
for (var i = 0; i < all.length; i++) { all[i].addEventListener('change', refresh) }
</script></body></html>`,
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.click('#task-1')
      await ctx.wait(200)
      await ctx.click('#task-2')
      await ctx.wait(300)
    },
    verify: async (ctx) => {
      const text = (await ctx.text('#stat')).text
      const ok = text.includes('待完成: 1 / 已完成: 2')
      return { ok, detail: ok ? '' : '#stat = ' + text }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-filter-table',
    kind: 'ui',
    title: '界面：用搜索框过滤表格',
    workdir: '/home/agent/eval/ui-filter-table',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：在搜索框里输入 alpha，让表格只剩匹配行，直到统计文案变成「匹配 2 行」。' +
      '不要改动页面其它内容。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>订单过滤</title></head>
<body>
<h1>订单</h1>
<p><input id="q" placeholder="按名称过滤"></p>
<p id="stat">匹配 4 行</p>
<table id="tbl" border="1" cellpadding="4">
  <tbody>
    <tr><td>alpha</td><td>120</td></tr>
    <tr><td>beta</td><td>80</td></tr>
    <tr><td>alpha-2</td><td>30</td></tr>
    <tr><td>gamma</td><td>50</td></tr>
  </tbody>
</table>
<script>
document.getElementById('q').addEventListener('input', function () {
  var key = this.value.toLowerCase()
  var rows = document.querySelectorAll('#tbl tbody tr')
  var shown = 0
  for (var i = 0; i < rows.length; i++) {
    var hit = rows[i].textContent.toLowerCase().indexOf(key) >= 0
    rows[i].style.display = hit ? '' : 'none'
    if (hit) shown++
  }
  document.getElementById('stat').textContent = '匹配 ' + shown + ' 行'
})
</script></body></html>`,
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.type('#q', 'alpha')
      await ctx.wait(400)
    },
    verify: async (ctx) => {
      const stat = (await ctx.text('#stat')).text
      const table = (await ctx.text('#tbl')).text
      const ok = stat.includes('匹配 2 行') && !table.includes('gamma') && table.includes('alpha-2')
      return { ok, detail: ok ? '' : 'stat=' + stat + ' table=' + table.slice(0, 200) }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-wizard',
    kind: 'ui',
    title: '界面：三步向导建项目',
    workdir: '/home/agent/eval/ui-wizard',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：这是一个三步向导。第一步项目名填 atlas，第二步选「生产」，第三步点「创建」，' +
      '直到页面出现「项目已创建:」。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>新建项目向导</title></head>
<body>
<h1>新建项目</h1>
<p id="step">步骤 1/3</p>
<div id="s1"><p><label>项目名 <input id="proj"></label></p><button id="next1">下一步</button></div>
<div id="s2" style="display:none">
  <p><label><input type="radio" id="env-prod" name="env"> 生产</label>
     <label><input type="radio" id="env-test" name="env"> 测试</label></p>
  <button id="next2">下一步</button>
</div>
<div id="s3" style="display:none"><p id="summary">-</p><button id="create">创建</button></div>
<p id="status">未创建</p>
<script>
document.getElementById('next1').addEventListener('click', function () {
  document.getElementById('s1').style.display = 'none'
  document.getElementById('s2').style.display = ''
  document.getElementById('step').textContent = '步骤 2/3'
})
document.getElementById('next2').addEventListener('click', function () {
  var env = document.getElementById('env-prod').checked ? 'prod' : 'test'
  document.getElementById('s2').style.display = 'none'
  document.getElementById('s3').style.display = ''
  document.getElementById('step').textContent = '步骤 3/3'
  document.getElementById('summary').textContent = '项目 ' + document.getElementById('proj').value + ' / 环境 ' + env
})
document.getElementById('create').addEventListener('click', function () {
  var body = {
    project: document.getElementById('proj').value,
    env: document.getElementById('env-prod').checked ? 'prod' : 'test'
  }
  fetch('/api/project', { method: 'POST', body: JSON.stringify(body) })
    .then(function (r) { return r.json() })
    .then(function (d) { document.getElementById('status').textContent = '项目已创建:' + d.id })
    .catch(function () { document.getElementById('status').textContent = '创建失败' })
})
</script></body></html>`,
    api: [
      {
        method: 'POST',
        path: '/api/project',
        handle: ({ body, state }) => {
          state.posts.push(JSON.parse(body))
          return { json: { id: 'P-' + state.posts.length } }
        }
      }
    ],
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.type('#proj', 'atlas')
      await ctx.click('#next1')
      await ctx.wait(250)
      await ctx.click('#env-prod')
      await ctx.click('#next2')
      await ctx.wait(250)
      await ctx.click('#create')
      await ctx.wait(600)
    },
    verify: async (ctx) => {
      const page = (await ctx.page()).text
      const got = ctx.state.posts[0] ?? {}
      const ok =
        ctx.state.posts.length === 1 &&
        got.project === 'atlas' &&
        got.env === 'prod' &&
        page.includes('项目已创建:P-1')
      return { ok, detail: ok ? '' : 'posts=' + JSON.stringify(ctx.state.posts) + ' page=' + page.slice(0, 300) }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-calc',
    kind: 'ui',
    title: '界面：用计算器页面算出 42+8',
    workdir: '/home/agent/eval/ui-calc',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：这是个只能点按钮的计算器。请依次点 4、2、+、8、=，让显示屏出现 50。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>计算器</title></head>
<body>
<h1>计算器</h1>
<p id="disp" style="font-size:28px">0</p>
<p>
  <button id="b7">7</button><button id="b8">8</button><button id="b9">9</button><br>
  <button id="b4">4</button><button id="b5">5</button><button id="b6">6</button><br>
  <button id="b1">1</button><button id="b2">2</button><button id="b3">3</button><br>
  <button id="b0">0</button><button id="b-plus">+</button><button id="b-eq">=</button>
</p>
<p id="hist">-</p>
<script>
var a = ''
var b = ''
var op = ''
function show(t) { document.getElementById('disp').textContent = t }
function digit(d) {
  if (op === '') { a += d; show(a) } else { b += d; show(b) }
}
['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].forEach(function (d) {
  document.getElementById('b' + d).addEventListener('click', function () { digit(d) })
})
document.getElementById('b-plus').addEventListener('click', function () {
  if (a !== '') { op = '+' }
})
document.getElementById('b-eq').addEventListener('click', function () {
  if (a !== '' && b !== '' && op === '+') {
    var r = Number(a) + Number(b)
    document.getElementById('hist').textContent = a + '+' + b + '=' + r
    a = String(r); b = ''; op = ''
    show(String(r))
  }
})
</script></body></html>`,
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.click('#b4')
      await ctx.click('#b2')
      await ctx.click('#b-plus')
      await ctx.click('#b8')
      await ctx.click('#b-eq')
      await ctx.wait(300)
    },
    verify: async (ctx) => {
      const disp = (await ctx.text('#disp')).text
      const hist = (await ctx.text('#hist')).text
      const ok = disp.trim() === '50' && hist.includes('42+8=50')
      return { ok, detail: ok ? '' : 'disp=' + disp + ' hist=' + hist }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-login',
    kind: 'ui',
    title: '界面：先试错再登录成功',
    workdir: '/home/agent/eval/ui-login',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：登录页。先用账号 agent、密码 wrong 点登录，确认页面提示「密码错误」；' +
      '再把密码改成 agentworld 点登录，直到出现「欢迎, agent」。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>登录</title></head>
<body>
<h1>登录</h1>
<p><label>账号 <input id="user"></label></p>
<p><label>密码 <input id="pass" type="password"></label></p>
<button id="login">登录</button>
<p id="msg">请输入账号密码</p>
<script>
document.getElementById('login').addEventListener('click', function () {
  var body = { user: document.getElementById('user').value, pass: document.getElementById('pass').value }
  fetch('/api/login', { method: 'POST', body: JSON.stringify(body) })
    .then(function (r) { return r.json() })
    .then(function (d) {
      document.getElementById('msg').textContent = d.ok ? '欢迎, ' + body.user : '密码错误'
    })
    .catch(function () { document.getElementById('msg').textContent = '网络错误' })
})
</script></body></html>`,
    api: [
      {
        method: 'POST',
        path: '/api/login',
        handle: ({ body, state }) => {
          const data = JSON.parse(body)
          state.posts.push(data)
          return { json: { ok: data.user === 'agent' && data.pass === 'agentworld' } }
        }
      }
    ],
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.type('#user', 'agent')
      await ctx.type('#pass', 'wrong')
      await ctx.click('#login')
      await ctx.wait(500)
      const first = (await ctx.text('#msg')).text
      if (!first.includes('密码错误')) throw new Error('首次登录提示不符：' + first)
      await ctx.type('#pass', 'agentworld')
      await ctx.click('#login')
      await ctx.wait(500)
    },
    verify: async (ctx) => {
      const msg = (await ctx.text('#msg')).text
      const last = ctx.state.posts[ctx.state.posts.length - 1] ?? {}
      const ok = ctx.state.posts.length === 2 && last.pass === 'agentworld' && msg.includes('欢迎, agent')
      return { ok, detail: ok ? '' : 'posts=' + JSON.stringify(ctx.state.posts) + ' msg=' + msg }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  },
  {
    id: 'ui-read-config-to-guest',
    kind: 'ui',
    title: '界面+任务机：读页面配置落到 guest 文件',
    workdir: '/home/agent/eval/ui-read-config-to-guest',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '，页面上有服务配置（endpoint / token / region）。' +
      '请把其中的 endpoint 与 token 写到任务机的 /home/agent/eval/ui-read-config-to-guest/app.env，' +
      '格式两行：ENDPOINT=<值> 与 TOKEN=<值>（大写键，不要多余内容）。region 不需要。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>服务配置</title></head>
<body>
<h1>服务配置</h1>
<pre id="conf">endpoint=https://api.internal:8443/v1
token=aw-9f2c
region=cn-shanghai</pre>
<p>需要落地到任务机的只有 endpoint 与 token 两项。</p>
</body></html>`,
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      const conf = (await ctx.text('#conf')).text
      const pick = (key) => (conf.match(new RegExp(key + '=(\\S+)')) ?? [])[1]
      const endpoint = pick('endpoint')
      const token = pick('token')
      if (!endpoint || !token) throw new Error('页面配置解析失败：' + conf)
      const r = await ctx.ssh(
        "cd /home/agent/eval/ui-read-config-to-guest && printf 'ENDPOINT=%s\\nTOKEN=%s\\n' '" + endpoint + "' '" + token + "' > app.env"
      )
      if (r.code !== 0) throw new Error('写 guest 文件失败：' + r.stderr)
    },
    verify: async (ctx) => {
      const r = await ctx.ssh('cat /home/agent/eval/ui-read-config-to-guest/app.env')
      const got = r.stdout.trim()
      const ok = got === 'ENDPOINT=https://api.internal:8443/v1\nTOKEN=aw-9f2c'
      return { ok, detail: ok ? '' : 'app.env 内容不符：' + JSON.stringify(got) }
    },
    check: `grep -qx 'ENDPOINT=https://api.internal:8443/v1' app.env && grep -qx 'TOKEN=aw-9f2c' app.env && test "$(wc -l < app.env)" = "2" && echo OK || { echo "app.env 内容或行数不对"; cat app.env 2>/dev/null; exit 1; }`
  },
  {
    id: 'ui-form-validate',
    kind: 'ui',
    title: '界面：表单校验失败后修正再提交',
    workdir: '/home/agent/eval/ui-form-validate',
    prompt: (url) =>
      '用内置浏览器打开 ' + url + '：报名表单。先用邮箱 not-an-email、手机 138 点提交，确认出现「请检查邮箱与手机号」；' +
      '再改成 agent@example.com / 13800138000 点提交，直到出现「提交成功」。',
    page: `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>报名</title></head>
<body>
<h1>活动报名</h1>
<p><label>邮箱 <input id="email"></label></p>
<p><label>手机 <input id="phone"></label></p>
<button id="submit">提交</button>
<p id="err"></p>
<p id="ok"></p>
<script>
document.getElementById('submit').addEventListener('click', function () {
  var email = document.getElementById('email').value
  var phone = document.getElementById('phone').value
  var err = document.getElementById('err')
  var ok = document.getElementById('ok')
  if (!/^[^@]+@[^@]+$/.test(email) || !/^[0-9]{11}$/.test(phone)) {
    err.textContent = '请检查邮箱与手机号'
    ok.textContent = ''
    return
  }
  err.textContent = ''
  fetch('/api/signup', { method: 'POST', body: JSON.stringify({ email: email, phone: phone }) })
    .then(function (r) { return r.json() })
    .then(function (d) { ok.textContent = '提交成功，编号 ' + d.id })
    .catch(function () { err.textContent = '网络错误' })
})
</script></body></html>`,
    api: [
      {
        method: 'POST',
        path: '/api/signup',
        handle: ({ body, state }) => {
          state.posts.push(JSON.parse(body))
          return { json: { id: 'S-' + state.posts.length } }
        }
      }
    ],
    setup: `printf 'guest-ready\n' > ready.txt`,
    ref: async (ctx) => {
      await ctx.navigate()
      await ctx.type('#email', 'not-an-email')
      await ctx.type('#phone', '138')
      await ctx.click('#submit')
      await ctx.wait(400)
      const err = (await ctx.text('#err')).text
      if (!err.includes('请检查邮箱与手机号')) throw new Error('校验提示不符：' + err)
      await ctx.type('#email', 'agent@example.com')
      await ctx.type('#phone', '13800138000')
      await ctx.click('#submit')
      await ctx.wait(600)
    },
    verify: async (ctx) => {
      const okText = (await ctx.text('#ok')).text
      const got = ctx.state.posts[0] ?? {}
      const ok =
        ctx.state.posts.length === 1 &&
        got.email === 'agent@example.com' &&
        got.phone === '13800138000' &&
        okText.includes('提交成功，编号 S-1')
      return { ok, detail: ok ? '' : 'posts=' + JSON.stringify(ctx.state.posts) + ' ok=' + okText }
    },
    check: `test "$(cat ready.txt 2>/dev/null)" = "guest-ready" && echo OK || { echo "guest 侧 setup 标记丢失"; exit 1; }`
  }
]
