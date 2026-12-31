import {
  widgetAccents, widgetBackgrounds, widgetIcons, widgetLimits, widgetPatterns,
} from '../../shared/widgets'

// Длинное описание доступно только по запросу. Имена токенов совпадают
// с теми, которые принимает проверка дерева на сервере.
export const widgetGuide = {
  commands: [
    'Передай changeWidgets({commands:[...]}) до 12 команд. Все ID бери из каталога, справочников, runQuery, refs и widgets. Только источники этого раздела.',
    'Создать {op:"create", sectionId, title, template, bindings, style?}. Вместо template допустим собственный root. Пользовательский template — id из templates, задай заново все источники.',
    'Для остальных op всегда нужны sectionId, widgetId (=id виджета), expectedVersion (=version).',
    'edit с одним или несколькими title, style, bindings, patches. Меняй только необходимые свойства. style и bindings дополняются, неиспользуемые привязки удалённых блоков снимаются сами.',
    'Чтобы перевести карточку на расчёт, передай в edit только bindings для её слота. Возьми текущую версию виджета.',
    'Для одного показателя configure с comparison:true или false включает или выключает сравнение за период или с предыдущим днём с данными, view:number|line|bar меняет компактный вид.',
    'copy с recordId и title повторяет вид для другой записи той же таблицы, включая фильтры. Не меняй исходный виджет. saveTemplate с name сохраняет только оформление.',
    'pin с pinned:true для Главной, false для открепления. resize с size. move с beforeId (null в конец) для обзора раздела. remove убирает виджет.',
    'На Главной describeWidgets({}) показывает видимые карточки в текущем порядке с sectionId. С аргументом sectionId показывает все карточки раздела. Для перемещения на Главной используй moveHome. beforeId — следующая карточка того же раздела, null ставит в конец. Чтобы поставить первой, передай ID текущей первой. Порядок обзора сохранится.',
    'Только на Главной: resizeHome с size (small, medium, wide, full) задаёт ширину homeSize независимо от обзора. removeHome убирает карточку только с Главной, кроме последней в разделе.',
    'Для текущих чисел вызови describeWidgets({values:true}). На Главной добавь sectionId. values[слот] содержит value, type и единицу unit, если она задана. Учитывай null и ошибки в errors или самом значении.',
    'Главная показывает закреплённые карточки раздела, а если закреплений нет, первые две. Если есть закрепления и нужной карточки среди них нет, для показа закрепи её по просьбе. Сортировка Главной идёт по homePosition, при его отсутствии по position. Скрытый раздел верни через setSectionHome, карточки заново не создавай.',
    'automatic:true — предварительный обзор без сохранения. Для явной просьбы создать карточку используй create, он заменит предварительный обзор. Для настройки предложенного вида можно edit с версией 0. Существующий сохранённый виджет редактируй на месте.',
  ],
  slots: [
    'bindings — объект {имяСлота:источник}. Для значения строки, включая вычисляемый столбец, {kind:"record",collectionId,recordId,fieldId}. Без fieldId — название записи. Для одиночной привязки выбирай основную запись, если не просят все.',
    'Для запроса {kind:"query",query:аргументы runQuery,key?:ключ результата}. Одиночное значение читает первое поле первой строки, если key не задан. Периоды относительные. При наличии даты действия для последних записей ставь timeline:"current", для ближайших timeline:"future". Период существующего списка меняй только по просьбе. Не выдумывай значения и пределы. Числа выводи через slot.',
    'Если число нужно только этой карточке, считай в ней без новых столбцов и ссылок. Столбец нужен для результата по каждой строке, отбора, сортировки или другого расчёта.',
    'Привязка расчёта {kind:"formula",inputs:{имя:привязка},formula:дерево}. Вход — числовое поле записи или один итог запроса с aggregates без select, groupBy и offset. Если итогов несколько, укажи key нужного. Дай входам понятные имена для показа. Используй все входы. Подходит для value, pair и совместимых progress или dots.',
    'Узлы дерева: {op:"input",name:имяВхода}, {op:"value",value:число,unit?}, {op:"add"|"subtract"|"multiply"|"divide",left,right}, {op:"round",value:узел,scale:0…12}, {op:"firstOf",items:[узлы]}. Константа — целое, десятичная строка или {amount,currency}. До 6 уровней и 30 узлов. Для суммы и разности нужны совместимые единицы или одна валюта. firstOf выбирает первое непустое, ошибка остаётся видимой.',
  ],
  templates: {
    card: 'Карточка. Слоты value, опционально name и caption. В stack root заголовок title и stack body с числом value размера lg и подписью caption, если задана.',
    number: 'Число. Слоты value и опционально name, caption.',
    progress: 'Прогресс. Слоты value, limit и опционально name, caption.',
    chart: 'График. Слот data и свойство chartType (line, bar, table, number).',
    list: 'Список. Слот data с запросом до 5 строк и 3 столбцов. Необязательный name.',
  },
  patches: [
    '{op:"set",id,props:{size:"xl"}} меняет свойство блока. {op:"remove",id} убирает блок. Подпись — caption или, если его нет, title. Сохраняй подписанные строки pair с другими показателями.',
    'Для подписи из данных используй slot (например, название записи через record без fieldId). Не дублируй её в text.',
    '{op:"insert",parentId,block,beforeId?} добавляет в конец либо перед beforeId. Дополнительный показатель снизу — добавь в root блок {kind:"pair",id:"extra",label:"Название показателя",slot:"extra"} и bindings.extra.',
    '{op:"move",id,parentId,beforeId?}, {op:"swap",id,withId}, {op:"replace",id,block}.',
  ],
  blocks: [
    'У каждого блока уникальный короткий id и kind. Вложенность до 4, идентификаторы начинай с буквы. Без HTML и CSS.',
    'stack, row (до 3), columns (ровно 2) с children:[блоки], gap?:none|xs|sm|md|lg, align?:top|bottom|between.',
    'title, caption с text или slot. value с slot и size?:md|lg|xl. pair с label и slot. progress и dots с slot и limit (имя слота предела, для dots до 32 целых точек).',
    'list, sparkline с slot. chart с slot и chartType только на surface без узора. icon с name из icons. Для списка, графика и xl нужна отдельная строка.',
  ],
  style: {
    sizeAndBlockLimit: widgetLimits, background: widgetBackgrounds, pattern: widgetPatterns, accent: widgetAccents,
    hint: 'Тёмный фон ink, градиенты ocean, forest и sunset. Цвет текста выбирает интерфейс.',
  },
  icons: widgetIcons,
}
