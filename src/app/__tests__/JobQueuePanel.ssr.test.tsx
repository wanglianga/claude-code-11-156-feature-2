import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { JobQueuePanel } from '../JobQueuePanel';
import { PlaceResourcePanel } from '../PlaceResourcePanel';
import { LabApi } from '../useLab';
import { JobScheduler } from '../../core/jobs';
import { TIMED_CONTENTION_SEED, timedContentionExample } from '../../core/examples';

/** 用真实调度器快照构造面板所需的最小 LabApi（交互回调在 SSR 中不会触发） */
function labOf(s: JobScheduler): LabApi {
  return {
    committed: s.def,
    jobSnap: s.snapshot(),
    enqueueJob: () => ({ ok: true as const }),
    jobStepNext: () => ({ moved: false, time: 0, phase: s.state.phase }),
    jobRunAll: () => {},
    cancelJob: () => {},
    resetJobs: () => {},
    loadExample: () => {},
  } as unknown as LabApi;
}

/** SSR 会在表达式边界插入 <!-- --> 注释，断言前剥掉以便匹配“文本+插值” */
function plain(html: string): string {
  return html.replace(/<!--.*?-->/g, '');
}

describe('JobQueuePanel / PlaceResourcePanel SSR（带作业状态）', () => {
  it('t=0 快照：A 工作中持有 #1、B 等待并显示阻塞原因；资源账显示 F0/W1/R1', () => {
    const s = new JobScheduler(timedContentionExample());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // t=0：A 开始，B 等待
    const lab = labOf(s);

    const html = plain(renderToString(<JobQueuePanel lab={lab} />));
    expect(html).toContain('A 长5');
    expect(html).toContain('B 短1');
    expect(html).toContain('工作中');
    expect(html).toContain('等待中');
    expect(html).toContain('自由标记不足'); // B 的实时阻塞原因
    expect(html).toContain('预计完成 t=5');
    expect(html).toContain('#1'); // 事件代号流 / 作业号

    const resHtml = plain(renderToString(<PlaceResourcePanel lab={lab} />));
    expect(resHtml).toContain('自由 0');
    expect(resHtml).toContain('在制 1');
    expect(resHtml).toContain('预约 1');
    expect(resHtml).toContain('J#1×1');
    expect(resHtml).toContain('J#1'); // 在制分组
    expect(resHtml).toContain('F0+R1=1'); // 守恒式
    expect(resHtml).toContain('初始标记'); // #1 来源（WIP gid 的 title）
  });

  it('取消后快照：卡片显示已取消与原代号归还，资源账改挂 B 的在制', () => {
    const s = new JobScheduler(timedContentionExample());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // t0 A 工作
    s.cancelJob(1); // 立即取消 A；B 同刻抢到 #1 开始
    const lab = labOf(s);

    const html = plain(renderToString(<JobQueuePanel lab={lab} />));
    expect(html).toContain('已取消');
    expect(html).toContain('原输入代号');
    expect(html).toContain('#1');
    // B 已在取消流水线上开始
    expect(html).toContain('预计完成 t=1');

    const resHtml = plain(renderToString(<PlaceResourcePanel lab={lab} />));
    // #1 现在挂在 B（jobNo=2）的在制下；A 的预约已撤
    expect(resHtml).toContain('J#2');
    expect(resHtml).not.toContain('J#1×1');
  });

  it('终局快照：A@5/B@6 完成卡片与完成事件、最终自由 #3 来源为作业', () => {
    const s = new JobScheduler(timedContentionExample());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.runToQuiescence();
    const lab = labOf(s);

    const html = plain(renderToString(<JobQueuePanel lab={lab} />));
    expect(html).toContain('已完成');
    expect(html).toContain('原子提交于 t=5');
    expect(html).toContain('原子提交于 t=6');
    expect(html).toContain('全部 2 个作业已终态');

    const resHtml = plain(renderToString(<PlaceResourcePanel lab={lab} />));
    expect(resHtml).toContain('自由 1');
    expect(resHtml).toContain('#3');
    expect(resHtml).toContain('作业#2'); // #3 由 B 产出
  });
});
