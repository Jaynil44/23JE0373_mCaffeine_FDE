// Add / remove line-item rows. Only convenience: every value is re-parsed and checked on the server.
(function () {
  var tbody = document.querySelector('#lines tbody');
  var counter = tbody.rows.length;
  function renumber() {
    Array.prototype.forEach.call(tbody.rows, function (r, i) { r.cells[0].textContent = i + 1; });
  }
  document.getElementById('add-row').addEventListener('click', function () {
    var row = tbody.rows[tbody.rows.length - 1].cloneNode(true);
    var idx = counter++;
    row.querySelectorAll('input').forEach(function (inp) {
      inp.value = '';
      inp.name = inp.name.replace(/lines\[\d+\]/, 'lines[' + idx + ']');
    });
    row.querySelectorAll('.err').forEach(function (e) { e.remove(); });
    row.querySelectorAll('.invalid').forEach(function (e) { e.classList.remove('invalid'); });
    tbody.appendChild(row);
    renumber();
  });
  tbody.addEventListener('click', function (e) {
    if (!e.target.classList.contains('remove-row')) return;
    if (tbody.rows.length === 1) {
      e.target.closest('tr').querySelectorAll('input').forEach(function (i) { i.value = ''; });
    } else {
      e.target.closest('tr').remove();
    }
    renumber();
  });
})();
function confirmDelete(form) {
  var btn = form.querySelector('button');
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  btn.textContent = 'Click again to delete';
  return false;
}
