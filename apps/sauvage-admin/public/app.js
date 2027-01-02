// Comportamiento mínimo de la web real (INFRA-2497).
(function () {
  function applyDesk() {
    var l = document.getElementById('lienzo');
    if (l) l.classList.toggle('desk', window.innerWidth >= 900);
  }
  applyDesk();
  window.addEventListener('resize', applyDesk);

  // Fotos: solo se piden las que entran en pantalla. Mientras carga o
  // reintenta no se ve el icono roto: hueco neutro con icono. Un 404
  // confirmado enseña las iniciales; cualquier otro fallo (502/503/403 o red
  // caída) enseña icono neutro y dice «No se ha podido cargar la foto».
  function avisoFor(box) {
    var header = box.closest('header');
    if (header) {
      var h = header.querySelector('.aviso-foto');
      if (h) return h;
    }
    var cont = box.closest('.fila, .quien');
    if (!cont) return null;
    var existing = cont.querySelector('.aviso-foto');
    if (existing) return existing;
    var info = cont.querySelector(':scope > div:last-child') || cont;
    var p = document.createElement('p');
    p.className = 'apoyo aviso-foto';
    p.textContent = 'No se ha podido cargar la foto';
    p.hidden = true;
    info.appendChild(p);
    return p;
  }
  function estadoBox(box, estado) {
    box.classList.remove('sin-ver', 'letra');
    if (estado === 'cargando') return;
    if (estado === 'fallo' || estado === 'espera') box.classList.add('sin-ver');
    if (estado === 'iniciales') box.classList.add('letra');
  }
  function fallback(img) {
    var box = img.parentElement;
    if (!box) return;
    var base = String(img.getAttribute('data-src') || img.getAttribute('src') || '').split('?')[0];
    var aviso = avisoFor(box);
    var paso = img.dataset.reintento || '0';
    if (paso === '0') {
      img.dataset.reintento = '1';
      estadoBox(box, 'espera');
      setTimeout(function () { img.src = base + '?r=1'; }, 1500);
      return;
    }
    if (paso === '3') {
      estadoBox(box, 'fallo');
      if (aviso) aviso.hidden = false;
      return;
    }
    // Segundo fallo: por defecto es fallo (no «sin foto»). Solo un 404
    // confirmado pasa a iniciales; si la tercera petición trae la foto, se ve.
    img.dataset.reintento = '2';
    estadoBox(box, 'fallo');
    if (aviso) aviso.hidden = false;
    if (!base) return;
    fetch(base, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.status === 404) {
        estadoBox(box, 'iniciales');
        if (aviso) aviso.hidden = true;
      } else if (r.ok) {
        if (aviso) aviso.hidden = true;
        img.dataset.reintento = '3';
        img.src = base + '?r=2';
      }
    }).catch(function () {});
  }
  function cargarFoto(img) {
    if (!img.getAttribute('src') && img.getAttribute('data-src')) img.src = img.getAttribute('data-src');
  }
  var imgs = document.querySelectorAll('.foto img');
  imgs.forEach(function (img) {
    img.addEventListener('error', function () { fallback(img); });
    img.addEventListener('load', function () {
      var box = img.parentElement;
      if (!box) return;
      estadoBox(box, 'cargando');
      var aviso = avisoFor(box);
      if (aviso) aviso.hidden = true;
    });
  });
  if ('IntersectionObserver' in window) {
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) {
          cargarFoto(e.target);
          obs.unobserve(e.target);
        }
      });
    }, { rootMargin: '0px' });
    imgs.forEach(function (img) { obs.observe(img); });
  } else {
    imgs.forEach(cargarFoto);
  }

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
  // Dentro de Telegram no se enseña «Salir»: al volver a la Entrada, la Mini App entraría sola otra vez.
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.initData) document.body.classList.add('en-telegram');
  // Solo en la Entrada: en el resto de pantallas la sesión ya está abierta y no se vuelve a entrar.
  if (tg && tg.initData && document.getElementById('entrada-error')) {
    var fuera = document.getElementById('entrada-fuera');
    if (fuera) fuera.style.display = 'none';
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

  // S4: el cuadro del aviso crece con el texto para que se lea entero antes
  // de confirmar, también en móvil y con letra grande.
  document.querySelectorAll('textarea').forEach(function (ta) {
    function ajustar() {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 2 + 'px';
    }
    ajustar();
    ta.addEventListener('input', ajustar);
    window.addEventListener('resize', ajustar);
  });

  // «Ver el mensaje» y «Abrir en Telegram»: dentro de la Mini App se abren con la
  // función de Telegram (en su visor, no en un navegador aparte); fuera, enlace normal.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="https://t.me/"]') : null;
    if (!a) return;
    var tg = window.Telegram && window.Telegram.WebApp;
    if (!tg || !tg.initData) return;
    var href = a.getAttribute('href') || '';
    try {
      if (typeof tg.openTelegramLink === 'function') { e.preventDefault(); tg.openTelegramLink(href); return; }
      if (typeof tg.openLink === 'function') { e.preventDefault(); tg.openLink(href); }
    } catch (err) {}
  });

  // S4: copiar el enlace de invitación sin enviarlo.
  document.querySelectorAll('[data-copiar]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var texto = btn.getAttribute('data-copiar') || '';
      var hecho = function () {
        var prev = btn.textContent;
        btn.textContent = 'Copiado';
        setTimeout(function () { btn.textContent = prev; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(texto).then(hecho).catch(function () {});
      } else {
        var ta = document.createElement('textarea');
        ta.value = texto;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); hecho(); } catch (e) {}
        ta.remove();
      }
    });
  });
})();
