import React, { useState, useEffect, useMemo } from 'react';
import { Lead, LeadSurvey, SurveyQuestion, SurveyQuestionType, SurveyAnswer, USER_ROLES } from '../../types';
import { db } from '../../firebaseConfig';
import { collection, getDocs, doc, setDoc, updateDoc } from 'firebase/firestore';
import { useAuth } from '../../hooks/useAuth';
import { useLeads } from '../../hooks/useLeads';
import { saveAuditLog } from '../../services/audit';
import Button from '../ui/Button';

interface LeadSurveysTabProps {
  lead: Lead;
}

const CALL_REASONS = [
  'Seguimiento Rutinario',
  'Post-Instalación',
  'Post-Visita Técnica',
  'Revisión de Baja Facturación',
  'Atención de Incidencia / Queja',
  'Otro'
];

const LeadSurveysTab: React.FC<LeadSurveysTabProps> = ({ lead }) => {
  const { user } = useAuth();
  const { dispatch } = useLeads();
  const isManager = user?.role === USER_ROLES.Admin || user?.role === USER_ROLES.Supervisor;

  const [questions, setQuestions] = useState<SurveyQuestion[]>([]);
  const [loadingQuestions, setLoadingQuestions] = useState(true);
  const [saving, setSaving] = useState(false);

  // Vistas internas: 'list' (historial), 'new' (llenar encuesta), 'config' (gestionar preguntas)
  const [view, setView] = useState<'list' | 'new' | 'config'>('list');

  // Estados del formulario de nueva encuesta
  const [selectedContactOption, setSelectedContactOption] = useState('');
  const [customContactName, setCustomContactName] = useState('');
  const [callReason, setCallReason] = useState(CALL_REASONS[0]);
  const [requiresFollowUp, setRequiresFollowUp] = useState(false);
  const [notes, setNotes] = useState('');
  const [answersMap, setAnswersMap] = useState<Record<string, string | number | boolean>>({});

  // Estados para crear nueva pregunta (Admin/Supervisor)
  const [newQText, setNewQText] = useState('');
  const [newQType, setNewQType] = useState<SurveyQuestionType>('rating');
  const [newQOptions, setNewQOptions] = useState('');

  // Cargar preguntas desde Firebase
  useEffect(() => {
    const fetchQuestions = async () => {
      try {
        const snap = await getDocs(collection(db, 'survey_questions'));
        const loaded = snap.docs
          .map(d => ({ ...d.data(), id: d.id } as SurveyQuestion))
          .sort((a, b) => (a.order || 0) - (b.order || 0));
        setQuestions(loaded);
      } catch (err) {
        console.error('Error cargando preguntas de encuesta:', err);
      } finally {
        setLoadingQuestions(false);
      }
    };
    fetchQuestions();
  }, []);

  const activeQuestions = useMemo(() => questions.filter(q => q.isActive), [questions]);

  // Jalar contactos existentes del cliente automáticamente
  const contactOptions = useMemo(() => {
    const opts: string[] = [];
    if (lead.phone) opts.push(`Principal (${lead.name} - ${lead.phone})`);
    if (lead.phoneCaja) opts.push(`Caja (${lead.nameCaja || 'Sin nombre'} - ${lead.phoneCaja})`);
    if (lead.phoneAdmin) opts.push(`Admin (${lead.nameAdmin || 'Sin nombre'} - ${lead.phoneAdmin})`);
    if (lead.phoneGerente) opts.push(`Gerente (${lead.nameGerente || 'Sin nombre'} - ${lead.phoneGerente})`);
    if (lead.phoneTecnico) opts.push(`Técnico/TI (${lead.nameTecnico || 'Sin nombre'} - ${lead.phoneTecnico})`);
    opts.push('Otro contacto...');
    return opts;
  }, [lead]);

  const handleOpenNewSurvey = () => {
    setSelectedContactOption(contactOptions[0] || 'Otro contacto...');
    setCustomContactName('');
    setCallReason(CALL_REASONS[0]);
    setRequiresFollowUp(false);
    setNotes('');
    setAnswersMap({});
    setView('new');
  };

  const handleAnswerChange = (questionId: string, value: string | number | boolean) => {
    setAnswersMap(prev => ({ ...prev, [questionId]: value }));
  };

  const handleSaveSurvey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;

    const finalContact =
      selectedContactOption === 'Otro contacto...'
        ? customContactName.trim() || 'Contacto no especificado'
        : selectedContactOption;

    const formattedAnswers: SurveyAnswer[] = activeQuestions.map(q => ({
      questionId: q.id,
      questionText: q.text,
      questionType: q.type,
      value: answersMap[q.id] !== undefined ? answersMap[q.id] : ''
    }));

    const newSurvey: LeadSurvey = {
      id: Date.now().toString(),
      date: new Date().toISOString(),
      userId: user.id,
      userName: user.name,
      contactedPerson: finalContact,
      callReason,
      requiresFollowUp,
      notes: notes.trim(),
      answers: formattedAnswers
    };

    const updatedSurveys = [newSurvey, ...(lead.surveys || [])];

    setSaving(true);
    try {
      const leadRef = doc(db, 'leads', lead.id);
      await updateDoc(leadRef, {
        surveys: updatedSurveys,
        lastUpdate: new Date().toISOString()
      });

      dispatch({
        type: 'UPDATE_LEAD',
        payload: { ...lead, surveys: updatedSurveys, lastUpdate: new Date().toISOString() }
      });

      await saveAuditLog({
        userId: user.id,
        userName: user.name,
        action: 'EDITAR',
        module: 'PROSPECTOS',
        entityId: lead.id,
        entityName: lead.name,
        details: `Registró llamada de satisfacción (${callReason})${requiresFollowUp ? ' [REQUIERE SEGUIMIENTO]' : ''}`,
        timestamp: new Date().toISOString()
      });

      setView('list');
    } catch (err) {
      console.error('Error guardando encuesta:', err);
      alert('No se pudo guardar la encuesta. Intenta de nuevo.');
    } finally {
      setSaving(false);
    }
  };

  // --- GESTIÓN DE PREGUNTAS (Solo Admin / Supervisor) ---
  const handleAddQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newQText.trim()) return;

    const id = doc(collection(db, 'survey_questions')).id;
    const parsedOptions =
      newQType === 'select'
        ? newQOptions.split(',').map(o => o.trim()).filter(Boolean)
        : [];

    if (newQType === 'select' && parsedOptions.length < 2) {
      alert('Para preguntas de selección múltiple, ingresa al menos 2 opciones separadas por coma.');
      return;
    }

    const questionObj: SurveyQuestion = {
      id,
      text: newQText.trim(),
      type: newQType,
      ...(newQType === 'select' ? { options: parsedOptions } : {}),
      isActive: true,
      order: questions.length + 1,
      createdAt: new Date().toISOString()
    };

    try {
      await setDoc(doc(db, 'survey_questions', id), questionObj);
      setQuestions(prev => [...prev, questionObj]);
      setNewQText('');
      setNewQOptions('');
    } catch (err) {
      console.error('Error creando pregunta:', err);
      alert('Error al guardar la pregunta. Verifica las reglas de Firebase.');
    }
  };

  const handleToggleQuestion = async (q: SurveyQuestion) => {
    try {
      const nextStatus = !q.isActive;
      await updateDoc(doc(db, 'survey_questions', q.id), { isActive: nextStatus });
      setQuestions(prev => prev.map(item => (item.id === q.id ? { ...item, isActive: nextStatus } : item)));
    } catch (err) {
      console.error('Error actualizando pregunta:', err);
    }
  };

  const renderAnswerValue = (ans: SurveyAnswer) => {
    if (ans.value === '' || ans.value === undefined || ans.value === null) {
      return <span className="italic text-gray-400">Sin respuesta</span>;
    }
    if (ans.questionType === 'rating') {
      const num = Number(ans.value);
      return (
        <span className="text-yellow-500 font-bold tracking-wider">
          {'★'.repeat(num)}
          <span className="text-gray-300 dark:text-gray-600">{'★'.repeat(5 - num)}</span>
          <span className="ml-1.5 text-xs text-gray-600 dark:text-gray-400">({num}/5)</span>
        </span>
      );
    }
    if (ans.questionType === 'boolean') {
      return ans.value === true ? (
        <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">Sí</span>
      ) : (
        <span className="px-2 py-0.5 text-xs font-bold rounded-full bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400">No</span>
      );
    }
    return <span className="text-gray-800 dark:text-gray-200">{String(ans.value)}</span>;
  };

  const surveys = lead.surveys || [];

  return (
    <div className="space-y-4">
      {/* Barra superior de acciones */}
      <div className="flex flex-wrap justify-between items-center gap-2">
        <div className="flex gap-2 w-full sm:w-auto">
          {view === 'list' ? (
            <Button onClick={handleOpenNewSurvey} className="w-full sm:w-auto text-sm py-1.5">
              + Registrar Llamada / Encuesta
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => setView('list')} className="w-full sm:w-auto text-sm py-1.5">
              ← Volver al Historial
            </Button>
          )}
        </div>

        {isManager && view !== 'config' && (
          <button
            type="button"
            onClick={() => setView('config')}
            className="text-xs font-semibold text-gray-600 hover:text-primary-600 dark:text-gray-400 dark:hover:text-primary-400 flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 w-full sm:w-auto justify-center"
          >
            ⚙️ Configurar Preguntas ({activeQuestions.length})
          </button>
        )}
      </div>

      {/* VISTA 1: CONFIGURACIÓN DE PREGUNTAS (Solo Admin/Supervisor) */}
      {view === 'config' && isManager && (
        <div className="space-y-4 bg-gray-50 dark:bg-gray-800/60 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
          <h4 className="font-bold text-gray-800 dark:text-white text-sm">Gestor de Preguntas de Satisfacción</h4>

          <form onSubmit={handleAddQuestion} className="space-y-3 bg-white dark:bg-gray-800 p-3 rounded-lg border border-gray-200 dark:border-gray-700">
            <div>
              <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300 mb-1">Nueva Pregunta *</label>
              <input
                type="text"
                value={newQText}
                onChange={e => setNewQText(e.target.value)}
                placeholder="Ej: ¿Cómo califica la atención del técnico en la visita?"
                required
                className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-md dark:bg-gray-700 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300 mb-1">Tipo de Respuesta</label>
                <select
                  value={newQType}
                  onChange={e => setNewQType(e.target.value as SurveyQuestionType)}
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-md dark:bg-gray-700 dark:text-white"
                >
                  <option value="rating">⭐ Estrellas (1 a 5)</option>
                  <option value="boolean">✅ Sí / No</option>
                  <option value="select">📋 Opciones Múltiples</option>
                  <option value="text">📝 Texto Libre</option>
                </select>
              </div>

              {newQType === 'select' && (
                <div>
                  <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300 mb-1">Opciones (separadas por coma)</label>
                  <input
                    type="text"
                    value={newQOptions}
                    onChange={e => setNewQOptions(e.target.value)}
                    placeholder="Ej: Excelente, Bueno, Regular, Malo"
                    required
                    className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-md dark:bg-gray-700 dark:text-white"
                  />
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <Button type="submit" className="w-full sm:w-auto text-xs py-1.5">
                + Agregar Pregunta
              </Button>
            </div>
          </form>

          <div className="space-y-2">
            <p className="text-xs font-bold text-gray-500 uppercase">Preguntas Existentes</p>
            {questions.length === 0 ? (
              <p className="text-xs text-gray-500 italic">Aún no has creado preguntas.</p>
            ) : (
              questions.map(q => (
                <div
                  key={q.id}
                  className={`flex flex-wrap sm:flex-nowrap justify-between items-center gap-2 p-3 rounded-lg border ${
                    q.isActive
                      ? 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700'
                      : 'bg-gray-100 dark:bg-gray-900 border-dashed border-gray-300 dark:border-gray-700 opacity-60'
                  }`}
                >
                  <div className="flex-1">
                    <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{q.text}</p>
                    <span className="text-[11px] text-gray-500 uppercase">
                      Tipo: {q.type === 'rating' ? 'Estrellas 1-5' : q.type === 'boolean' ? 'Sí / No' : q.type === 'select' ? `Opciones (${q.options?.join(', ')})` : 'Texto'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleQuestion(q)}
                    className={`text-xs font-bold px-3 py-1 rounded-full ${
                      q.isActive
                        ? 'bg-green-100 text-green-700 hover:bg-green-200'
                        : 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                    }`}
                  >
                    {q.isActive ? 'Activa' : 'Inactiva'}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* VISTA 2: FORMULARIO PARA REGISTRAR NUEVA ENCUESTA */}
      {view === 'new' && (
        <form onSubmit={handleSaveSurvey} className="space-y-4 bg-gray-50 dark:bg-gray-800/60 p-4 rounded-xl border border-gray-200 dark:border-gray-700">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 mb-1">Persona Contactada *</label>
              <select
                value={selectedContactOption}
                onChange={e => setSelectedContactOption(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
              >
                {contactOptions.map(opt => (
                  <option key={opt} value={opt}>{opt}</option>
                ))}
              </select>
              {selectedContactOption === 'Otro contacto...' && (
                <input
                  type="text"
                  value={customContactName}
                  onChange={e => setCustomContactName(e.target.value)}
                  placeholder="Nombre y teléfono de quien atendió..."
                  required
                  className="mt-2 w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
                />
              )}
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 mb-1">Motivo de la Llamada *</label>
              <select
                value={callReason}
                onChange={e => setCallReason(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
              >
                {CALL_REASONS.map(r => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Preguntas dinámicas */}
          {loadingQuestions ? (
            <p className="text-sm text-gray-500 text-center py-4">Cargando preguntas...</p>
          ) : activeQuestions.length === 0 ? (
            <div className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg text-xs text-yellow-800 dark:text-yellow-300">
              No hay preguntas activas configuradas aún. {isManager ? 'Usa "⚙️ Configurar Preguntas" para agregar las primeras.' : 'Puedes guardar tus comentarios generales abajo.'}
            </div>
          ) : (
            <div className="space-y-3 pt-2 border-t border-gray-200 dark:border-gray-700">
              {activeQuestions.map(q => (
                <div key={q.id} className="bg-white dark:bg-gray-800 p-3 rounded-lg border border-gray-200 dark:border-gray-700">
                  <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-2">{q.text}</label>

                  {q.type === 'rating' && (
                    <div className="flex items-center gap-2">
                      {[1, 2, 3, 4, 5].map(star => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => handleAnswerChange(q.id, star)}
                          className={`text-2xl transition-transform hover:scale-110 ${
                            Number(answersMap[q.id] || 0) >= star ? 'text-yellow-400' : 'text-gray-300 dark:text-gray-600'
                          }`}
                        >
                          ★
                        </button>
                      ))}
                      {answersMap[q.id] && (
                        <span className="text-xs font-bold text-gray-500 ml-2">{answersMap[q.id]} / 5</span>
                      )}
                    </div>
                  )}

                  {q.type === 'boolean' && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => handleAnswerChange(q.id, true)}
                        className={`flex-1 sm:flex-none px-4 py-1.5 text-sm font-semibold rounded-md border ${
                          answersMap[q.id] === true
                            ? 'bg-green-600 text-white border-green-600'
                            : 'bg-gray-50 text-gray-700 border-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:border-gray-600'
                        }`}
                      >
                        Sí
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAnswerChange(q.id, false)}
                        className={`flex-1 sm:flex-none px-4 py-1.5 text-sm font-semibold rounded-md border ${
                          answersMap[q.id] === false
                            ? 'bg-red-600 text-white border-red-600'
                            : 'bg-gray-50 text-gray-700 border-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:border-gray-600'
                        }`}
                      >
                        No
                      </button>
                    </div>
                  )}

                  {q.type === 'select' && (
                    <select
                      value={String(answersMap[q.id] || '')}
                      onChange={e => handleAnswerChange(q.id, e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
                    >
                      <option value="">Seleccione una opción...</option>
                      {(q.options || []).map(opt => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  )}

                  {q.type === 'text' && (
                    <textarea
                      rows={2}
                      value={String(answersMap[q.id] || '')}
                      onChange={e => handleAnswerChange(q.id, e.target.value)}
                      placeholder="Escribe la respuesta del cliente..."
                      className="w-full px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
                    />
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Comentarios y Alerta de seguimiento */}
          <div>
            <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 mb-1">Comentarios Adicionales</label>
            <textarea
              rows={2}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Resumen de la llamada, solicitudes o detalles importantes..."
              className="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md dark:text-white"
            />
          </div>

          <label className="flex items-center gap-2 p-3 rounded-lg bg-red-50/70 dark:bg-red-900/20 border border-red-200 dark:border-red-800 cursor-pointer">
            <input
              type="checkbox"
              checked={requiresFollowUp}
              onChange={e => setRequiresFollowUp(e.target.checked)}
              className="h-4 w-4 text-red-600 rounded border-gray-300 focus:ring-red-500"
            />
            <span className="text-xs font-bold text-red-700 dark:text-red-400">
              🚨 Requiere seguimiento urgente / visita técnica o escalación
            </span>
          </label>

          <div className="flex justify-end">
            <Button type="submit" disabled={saving} className="w-full sm:w-auto">
              {saving ? 'Guardando...' : 'Guardar Encuesta'}
            </Button>
          </div>
        </form>
      )}

      {/* VISTA 3: HISTORIAL DE ENCUESTAS DEL CLIENTE */}
      {view === 'list' && (
        <div className="space-y-3">
          {surveys.length === 0 ? (
            <div className="text-center py-8 bg-gray-50 dark:bg-gray-800 rounded-lg border border-dashed border-gray-300 dark:border-gray-600">
              <p className="text-sm text-gray-500 dark:text-gray-400 font-medium">
                Aún no hay llamadas de satisfacción registradas para este cliente.
              </p>
            </div>
          ) : (
            surveys.map(s => (
              <div
                key={s.id}
                className={`p-4 rounded-xl border shadow-sm space-y-3 ${
                  s.requiresFollowUp
                    ? 'bg-red-50/30 dark:bg-red-900/10 border-red-300 dark:border-red-800'
                    : 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700'
                }`}
              >
                <div className="flex flex-wrap justify-between items-start gap-2 border-b border-gray-100 dark:border-gray-700 pb-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300">
                        {s.callReason}
                      </span>
                      {s.requiresFollowUp && (
                        <span className="text-xs font-bold px-2 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">
                          🚨 Seguimiento Urgente
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                      <strong>Contactado:</strong> {s.contactedPerson}
                    </p>
                  </div>
                  <div className="text-left sm:text-right text-xs text-gray-400">
                    <div>{new Date(s.date).toLocaleDateString('es-CR')} {new Date(s.date).toLocaleTimeString('es-CR', { hour: '2-digit', minute: '2-digit' })}</div>
                    <div className="font-medium text-gray-600 dark:text-gray-300">Por: {s.userName}</div>
                  </div>
                </div>

                {s.answers && s.answers.length > 0 && (
                  <div className="space-y-1.5">
                    {s.answers.map((ans, idx) => (
                      <div key={idx} className="text-sm flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1 py-1 border-b border-gray-50 dark:border-gray-700/50 last:border-none">
                        <span className="text-gray-600 dark:text-gray-400 font-medium">{ans.questionText}</span>
                        <div>{renderAnswerValue(ans)}</div>
                      </div>
                    ))}
                  </div>
                )}

                {s.notes && (
                  <div className="text-xs bg-gray-50 dark:bg-gray-700/50 p-2.5 rounded-lg text-gray-700 dark:text-gray-300 whitespace-pre-wrap">
                    <strong>Comentarios:</strong> {s.notes}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};

export default LeadSurveysTab;