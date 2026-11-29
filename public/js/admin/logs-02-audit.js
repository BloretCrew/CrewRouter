(function (parts) {
  'use strict';
  Object.assign(parts, {
    formatRelativeTime(dateStr) {
      if (!dateStr) return '';
      const date = new Date(dateStr);
      if (Number.isNaN(date.getTime())) return '';
      const diff = Math.max(0, Date.now() - date.getTime());
      const seconds = Math.floor(diff / 1000);
      const minutes = Math.floor(seconds / 60);
      const hours = Math.floor(minutes / 60);
      const days = Math.floor(hours / 24);

      if (seconds < 60) return t('刚刚');
      if (minutes < 60) return `${minutes}${t('分钟前')}`;
      if (hours < 24) return `${hours}${t('小时前')}`;
      if (days < 30) return `${days}${t('天前')}`;
      return CRTime.formatDate(date);
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
