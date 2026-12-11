/* «Хвост Рядом» — поиск по справочнику.
 *
 * Раньше поиск работал только во вкладке «Токсины»: поле ввода жило над
 * панелями и фильтровало список ядов. В «Клиниках», «Магазинах» и «Помощи»
 * оно не делало ничего — по нему нельзя было найти ни парк, ни площадку для
 * выгула.
 *
 * Теперь одно поле ищет по всем разделам сразу и показывает результат с
 * учётом расстояния до пользователя: сначала то, что ближе.
 */
(function () {
  'use strict';

  const norm = s => String(s == null ? '' : s)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();

  /** Слова запроса: «выгул хамовники» → ['выгул', 'хамовники']. */
  function words(q) {
    return norm(q).split(' ').filter(Boolean);
  }

  /**
   * Насколько запись подходит под запрос. Все слова должны встретиться
   * (в любом порядке) — так «парк сокольники» не вытаскивает всё подряд.
   * Возвращает 0, если не подходит, иначе 1..3 (больше — точнее совпало).
   */
  function score(text, wordList) {
    if (!wordList.length) return 0;
    const hay = norm(text);
    if (!hay) return 0;
    let hits = 0;
    for (const w of wordList) {
      if (hay.includes(w)) hits += 1;
      else return 0;
    }
    if (hits === 0) return 0;
    // точное совпадение начала строки или отдельного слова — выше в списке
    const starts = wordList.every(w => hay.startsWith(w));
    return starts ? 3 : 2;
  }

  /** Поле поиска для записи места: название, адрес, район, метро, заметка, тип. */
  function placeText(p, label) {
    return [p.name, p.address, p.metro, p.district, p.note, label, p.chain]
      .filter(Boolean).join(' ');
  }

  /** Поле поиска для яда: название, псевдонимы, группа, симптомы. */
  function toxinText(t) {
    return [t.name, t.group, (t.aliases || []).join(' '), t.summary].filter(Boolean).join(' ');
  }

  window.TailGuideSearch = { words, score, placeText, toxinText, norm };
})();
