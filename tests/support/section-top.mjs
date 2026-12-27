/**
 * @file Measures a note section's first row in a browser test: its time, labels and buttons have
 * their middle on one line with the diamond beside them. Used by release-smoke.mjs (English and the
 * sample page) and arabic-smoke.mjs.
 */

/**
 * An expression for the page: every piece of a first line that is more than half a pixel off the
 * diamond's middle, as `[words, pixels]`, and how many pieces were measured.
 *
 * @param {string} [within] Selector of the element that holds the notes.
 * @returns {string} The expression; its value is `{ measured, off }`.
 */
export const sectionTops = (within = '#preview') => `(()=>{
  const middle=r=>(r.top+r.bottom)/2;let measured=0;const off=[];
  for(const section of document.querySelectorAll('${within} .note-section')){
    const mark=getComputedStyle(section,'::before'),
      line=section.getBoundingClientRect().top+parseFloat(mark.top)+parseFloat(mark.height)/2,
      pieces=[...section.querySelector('.section-top').children].map(e=>[e.textContent,e.getBoundingClientRect()]),
      first=pieces.filter(([,r])=>r.top<pieces[0][1].bottom);
    for(const [words,r] of first){measured++;const by=middle(r)-line;if(Math.abs(by)>0.5)off.push([words,Math.round(by*10)/10]);}
  }
  return {measured,off};})()`;
