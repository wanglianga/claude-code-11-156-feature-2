import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import App from '../App';

describe('App 渲染冒烟（node 环境 SSR，不触发 effect/IndexedDB）', () => {
  it('默认示例可完整渲染出标题、画布、并发步面板与基准入口', () => {
    const html = renderToString(<App />);
    expect(html).toContain('加权标记网实验室');
    expect(html).toContain('并发步');
    expect(html).toContain('满容交换');
    expect(html).toContain('net-canvas');
    // 默认网两条变迁都应渲染
    expect(html).toContain('T1 P1→P2');
    expect(html).toContain('T2 P2→P1');
  });

  it('时长作业队列视图默认挂载：协议说明、运输控制、资源账与经典示例入口均渲染', () => {
    const html = renderToString(<App />);
    // 新视图切换与面板标题
    expect(html).toContain('时长作业队列');
    expect(html).toContain('早保');
    expect(html).toContain('Eager-Reservation');
    expect(html).toContain('下一事件');
    expect(html).toContain('推进到终局');
    expect(html).toContain('自动播放');
    // 库所资源账（自由/在制/预约 + 生成代号说明）
    expect(html).toContain('库所资源账');
    expect(html).toContain('生成代号');
    // 工具栏内置的两个时长示例
    expect(html).toContain('时长队列 A5/B1 共享cap1');
    expect(html).toContain('时长队列 输出槽争抢+排空');
    // 作业队列入队表单的源变迁下拉包含默认网的两条变迁
    expect(html).toContain('T1 P1→P2');
  });
});
