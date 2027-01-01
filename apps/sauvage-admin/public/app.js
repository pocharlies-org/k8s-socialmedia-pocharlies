// Comportamiento mínimo de la web real (INFRA-2497).
(function () {
  function applyDesk() {
    var l = document.getElementById('lienzo');
    if (l) l.classList.toggle('desk', window.innerWidth >= 900);
  }
  applyDesk();
  window.addEventListener('resize', applyDesk);

  // Fotos que no cargan: iniciales en su hueco.
  function fallback(img) {
    var box = img.parentElement;
    if (!box || box.classList.contains('letra')) return;
    box.classList.add('letra');
    box.textContent = img.getAttribute('data-iniciales') || '?';
  }
  document.querySelectorAll('.foto img').forEach(function (img) {
    img.addEventListener('error', function () { fallback(img); });
    if (img.complete && img.naturalWidth === 0) fallback(img);
  });

  // Mini App de Telegram: entrar con el initData que trae la app.
  function showEntradaError(text, retry) {
    var slot = document.getElementById('entrada-error');
    if (!slot) return;
    slot.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'nota roja';
    box.setAttribute('role', 'alert');
    var d = document.createElement('div');
    var b = document.createElement('b');
    b.textContent = text;
    d.appendChild(b);
    if (retry !== false) {
      var btn = document.createElement('button');
      btn.className = 'btn';
      btn.type = 'button';
      btn.textContent = 'Probar otra vez';
      btn.addEventListener('click', function () { window.location.reload(); });
      d.appendChild(btn);
    }
    box.appendChild(d);
    slot.appendChild(box);
  }
  var tg = window.Telegram && window.Telegram.WebApp;
  var btn = document.getElementById('entrar-telegram');
  if (tg && tg.initData) {
    if (btn) btn.style.display = 'none';
    var sep = document.querySelector('.entrada .sep');
    if (sep) sep.style.display = 'none';
    var w = document.getElementById('widget-login');
    if (w) w.style.display = 'none';
    var slot = document.getElementById('entrada-error');
    if (slot) {
      slot.innerHTML = '';
      var p = document.createElement('p');
      p.className = 'apoyo';
      p.setAttribute('role', 'status');
      p.textContent = 'Entrando…';
      slot.appendChild(p);
    }
    fetch('/auth/miniapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData }),
      credentials: 'same-origin',
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { status: r.status, json: j };
        });
      })
      .then(function (x) {
        if (x.status === 200 && x.json && x.json.ok) {
          window.location.replace(x.json.redirect || '/hoy');
        } else if (x.json && x.json.error === 'not_allowed') {
          showEntradaError('No puedes entrar con esta cuenta. Si crees que es un error, habla con Luca.', false);
        } else {
          showEntradaError('No se ha podido comprobar tu cuenta. Cierra y vuelve a abrir la web desde Telegram.');
        }
      })
      .catch(function () {
        showEntradaError('No se ha podido comprobar tu cuenta. Mira si tienes internet y prueba otra vez.');
      });
  }
})();
