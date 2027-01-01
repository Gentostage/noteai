const vowel = /[аеиоуыэюя]/

function nextRegion(word: string, start: number) {
  for (let i = start + 1; i < word.length; i++) {
    if (vowel.test(word[i - 1]!) && !vowel.test(word[i]!)) return i + 1
  }
  return word.length
}

// Русский стемминг Snowball: окончания отсекаются после первой гласной,
// суффикс «ость» — после двух переходов от гласной к согласной.
function stem(word: string) {
  if (!/^[а-я]+$/.test(word)) return word
  const firstVowel = word.search(vowel)
  if (firstVowel < 0) return word
  const start = firstVowel + 1
  const prefix = word.slice(0, start)
  let rest = word.slice(start)
  const trim = (ending: RegExp) => {
    const shortened = rest.replace(ending, '')
    if (shortened === rest) return false
    rest = shortened
    return true
  }
  if (!trim(/ив(?:ши(?:сь)?)?$|ыв(?:ши(?:сь)?)?$|(?<=[ая])в(?:ши(?:сь)?)?$/)) {
    trim(/ся$|сь$/)
    if (trim(/ее$|ие$|ые$|ое$|ими$|ыми$|ей$|ий$|ый$|ой$|ем$|им$|ым$|ом$|его$|ого$|ему$|ому$|их$|ых$|ую$|юю$|ая$|яя$|ою$|ею$/)) {
      trim(/ивш$|ывш$|ующ$|(?<=[ая])(?:ем|нн|вш|ющ|щ)$/)
    } else if (!trim(/ила$|ыла$|ена$|ейте$|уйте$|ите$|или$|ыли$|ей$|уй$|ил$|ыл$|им$|ым$|ен$|ило$|ыло$|ено$|ят$|ует$|уют$|ит$|ыт$|ены$|ить$|ыть$|ишь$|ую$|ю$|(?<=[ая])(?:ла|на|ете|йте|ли|й|л|ем|н|ло|но|ет|ны|ть|ешь|нно)$/)) {
      trim(/иями$|ями$|ами$|ией$|иям$|ием$|иях$|ев$|ов$|ие$|ье$|еи$|ии$|ей$|ой$|ий$|ям$|ем$|ам$|ом$|ах$|ях$|ию$|ью$|ия$|ья$|[аеиоуыюяйь]$/)
    }
  }
  trim(/и$/)
  const r2 = nextRegion(word, nextRegion(word, 0))
  const derivation = rest.search(/ость?$/)
  if (derivation >= 0 && start + derivation >= r2) rest = rest.slice(0, derivation)
  if (!trim(/ь$/)) {
    trim(/ейше?$/)
    trim(/(?<=н)н$/)
  }
  // Отглагольное «-ировать» и название действия, например «импортировать» и «импорт».
  return (prefix + rest).replace(/(?<=[а-я]{4})ирова$/, '')
}

const stopWords = new Set('а без был была были было быть в вам вас весь во вот все вы где да даже для до его ее ей есть еще же за зачем здесь и из или им их к как какая какие какой кем ко когда кого кому кто куда ли меня мне может можно мой мы на над нам нас наш не него нее нет ни но ну о об он она они оно от по под после потом почему при про с себе себя свой со так такой там те тем то тут ты у уж уже хотя чем через что чтобы эта эти это эту'.split(' '))

export function helpWords(text: string) {
  const words = text.normalize('NFC').toLowerCase().replaceAll('ё', 'е').match(/[а-яa-z0-9]+/g) ?? []
  return new Set(words.filter(word => word.length > 1 && !stopWords.has(word)).map(stem))
}
