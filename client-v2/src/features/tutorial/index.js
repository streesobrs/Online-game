/**
 * 教程中心（#/tutorial）
 * - 统一展示全部教程及完成状态
 * - 可重看主引导与页面引导；场景引导可重置触发标记，进入对应场景时重新弹出
 */
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import {
  getTours,
  startTourById,
  resetTour,
  resetAllTutorials,
} from '../../components/onboarding.js';

export function renderTutorial(container) {
  const root = el('div', { class: 'tutorial-page' });
  const headerEl = el('div', { class: 'tutorial-header' });
  const bodyEl = el('div', { class: 'tutorial-body' });

  root.append(headerEl, bodyEl);
  container.innerHTML = '';
  container.append(root);

  function renderHeader() {
    headerEl.innerHTML = '';
    headerEl.append(
      el('div', { class: 'tutorial-header-main' }, [
        el('h2', { class: 'tutorial-title' }, '🎓 教程中心'),
        el('p', { class: 'tutorial-sub' }, '随时重看新手引导与各功能引导；场景内引导会在进入对应页面/对局时自动弹出。'),
      ]),
      el('div', { class: 'tutorial-header-actions' }, [
        el('button', { class: 'tutorial-btn', onClick: () => go('settings') }, '⚙️ 设置'),
        el('button', {
          class: 'tutorial-btn tutorial-btn--danger',
          onClick: () => {
            modal.show({
              title: '重置全部教程',
              content: '将重置新手主引导与所有场景引导的完成状态，下次进入对应页面时会重新弹出。确定继续？',
              confirmText: '重置全部',
              onConfirm: () => {
                resetAllTutorials();
                render();
                toast.success('已重置全部教程');
              },
            });
          },
        }, '🔄 重置全部'),
      ]),
    );
  }

  function statusBadge(done) {
    return el('span', { class: `tutorial-status ${done ? 'is-done' : ''}` }, done ? '✅ 已完成' : '未完成');
  }

  function mainCard(tour) {
    return el('div', { class: 'tutorial-card tutorial-card--main' }, [
      el('div', { class: 'tutorial-card-icon' }, tour.icon),
      el('div', { class: 'tutorial-card-info' }, [
        el('div', { class: 'tutorial-card-head' }, [
          el('span', { class: 'tutorial-card-name' }, tour.name),
          statusBadge(tour.done),
        ]),
        el('div', { class: 'tutorial-card-desc' }, tour.desc),
      ]),
      el('div', { class: 'tutorial-card-actions' }, [
        el('button', {
          class: 'tutorial-btn tutorial-btn--primary',
          onClick: () => startTourById('main', { force: true }),
        }, tour.done ? '重看引导' : '开始引导'),
        el('button', {
          class: 'tutorial-btn tutorial-btn--ghost',
          onClick: () => {
            resetTour('main');
            render();
            toast.success('已重置新手引导状态');
          },
        }, '重置状态'),
      ]),
    ]);
  }

  function tourCard(tour, scene = false) {
    return el('div', { class: 'tutorial-card' }, [
      el('div', { class: 'tutorial-card-icon' }, tour.icon),
      el('div', { class: 'tutorial-card-info' }, [
        el('div', { class: 'tutorial-card-head' }, [
          el('span', { class: 'tutorial-card-name' }, tour.name),
          statusBadge(tour.done),
        ]),
        el('div', { class: 'tutorial-card-desc' }, tour.desc),
      ]),
      el('div', { class: 'tutorial-card-actions' }, scene
        ? [
          el('button', {
            class: 'tutorial-btn',
            onClick: () => {
              resetTour(tour.id);
              render();
              toast.success(`已重置「${tour.name}」，进入对应场景时会自动弹出`);
            },
          }, '重置触发'),
        ]
        : [
          el('button', {
            class: 'tutorial-btn tutorial-btn--primary',
            onClick: () => startTourById(tour.id, { force: true }),
          }, tour.done ? '重看' : '开始'),
          el('button', {
            class: 'tutorial-btn tutorial-btn--ghost',
            onClick: () => {
              resetTour(tour.id);
              render();
              toast.success('已重置状态');
            },
          }, '重置'),
        ]),
    ]);
  }

  function section(title, subtitle, children) {
    return el('section', { class: 'tutorial-section' }, [
      el('div', { class: 'tutorial-section-head' }, [
        el('h3', { class: 'tutorial-section-title' }, title),
        subtitle ? el('span', { class: 'tutorial-section-sub' }, subtitle) : null,
      ]),
      el('div', { class: 'tutorial-grid' }, children),
    ]);
  }

  function render() {
    renderHeader();
    const tours = getTours();
    const main = tours.find((t) => t.kind === 'main');
    const pageTours = tours.filter((t) => t.kind === 'page');
    const sceneTours = tours.filter((t) => t.kind === 'scene');

    bodyEl.innerHTML = '';
    if (main) bodyEl.append(section('新手主引导', '首次登录自动弹出，可随时重看', [mainCard(main)]));
    bodyEl.append(section('页面引导', '点击开始后会跳转到对应页面并逐步高亮', pageTours.map((t) => tourCard(t))));
    bodyEl.append(section('场景内引导', '在对应对局或场景中触发，可重置后重新体验', sceneTours.map((t) => tourCard(t, true))));
  }

  render();
  return () => {
    container.innerHTML = '';
  };
}
