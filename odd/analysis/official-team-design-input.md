Design proposal contributed by Sam on 2026-11-27, stored verbatim as input.
It is not a selector result and not an approved configuration.
Its two team tables are hypotheses without evidence.

Si yo tuviera que diseñar el equipo oficial de Kairo Runtime desde cero, pero aprovechando todo lo que ya hemos construido, **no crearía un equipo de agentes con modelos permanentes. Crearía una organización de ingeniería con responsabilidades permanentes, modelos intercambiables y células de trabajo dinámicas.**

Nuestro objetivo no debería ser utilizar siempre el modelo más inteligente ni consumir la menor cantidad de tokens por lanzamiento. Debería ser maximizar la cantidad de trabajo correctamente terminado por cada unidad de recursos disponible.

Mi diseño tendría dos perfiles oficiales, Performance y Efficiency, sobre una misma arquitectura y con un único sistema de composición y routing.

Las asignaciones que propongo a continuación son mis recomendaciones iniciales basadas en nuestros catálogos e informes. No son resultados certificados del selector actual ni una propuesta para hardcodear los modelos.

## **1. Los modelos que utilizaría**

Considerando las generaciones que tenemos identificadas en nuestros proveedores:

| Modelo            | Función estratégica                                                           |
| ----------------- | ----------------------------------------------------------------------------- |
| Claude Opus 5.5   | Arquitectura, implementaciones complejas y razonamiento profundo              |
| Claude Sonnet 5.5 | Ingeniería general, implementación y coordinación cotidiana                   |
| Claude Haiku 5.5  | Exploración acotada, pruebas y operaciones repetitivas                        |
| GPT-6.2 Astra     | Arquitectura, revisión compleja y problemas de alta dificultad                |
| GPT-6.2 Sol       | Ingeniería general, implementación y revisión                                 |
| GPT-6.1 Terra     | Ingeniería equilibrada, análisis y validación                                 |
| GPT-6 Luna        | Operaciones sencillas, documentación y tareas deterministas                   |
| Claude Fable 5.2  | Candidato avanzado, actualmente bloqueado por nuestra política de facturación |

No utilizaría normalmente Claude 4.5, Claude 4.6, GPT-5.6 ni otras generaciones reemplazadas.

Tampoco utilizaría todos los modelos simplemente porque están disponibles. Cada uno debe justificar su presencia.

## **2. Mi equipo A — Performance**

Este sería mi punto de partida para proyectos complejos, sistemas de producción y tareas de ingeniería de alto impacto.

## **Master Orchestrator**

Claude Code

**Opus 5.5**

High

Codex CLI

**GPT-6.2 Astra**

High

Design Cell

**Technical Lead**

GPT-6.2 Astra

High

**Explorer**

Sonnet 5.5

Medium

Implementation Cell

**Builder**

Opus 5.5

High

**Documenter**

GPT-6 Luna

Low

Quality Cell

**Quality Lead**

GPT-6.1 Terra

High

**Reviewer**

GPT-6.2 Astra

High

**Security Reviewer**

GPT-6.2 Sol

High

**Test Repro Runner**

Haiku 5.5

Medium

Delivery Cell

**Deliverer**

GPT-6 Luna

Low

9 responsabilidades · 7 modelos físicos · 2 proveedores · Master separado

### **¿Por qué esta distribución?**

| Rol               | Justificación                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Master            | Necesita comprender objetivos globales, administrar contexto y coordinar decisiones complejas.                 |
| Technical Lead    | Astra como candidato de alta capacidad para diseño, arquitectura y decisiones difíciles.                       |
| Explorer          | Sonnet ofrece un punto de partida equilibrado para comprender código y dependencias sin utilizar siempre Opus. |
| Builder           | Opus para implementaciones complejas que requieren mayor razonamiento.                                         |
| Documenter        | Luna para documentación estructurada a partir de cambios ya verificados.                                       |
| Quality Lead      | Terra para definir y comprobar criterios de aceptación.                                                        |
| Reviewer          | Astra como candidato de alta capacidad e independiente del proveedor del Builder.                              |
| Security Reviewer | Sol para una segunda perspectiva especializada en seguridad.                                                   |
| Test Repro Runner | Haiku para ejecutar pruebas, reproducir errores y recoger resultados.                                          |
| Deliverer         | Luna para operaciones deterministas, siempre bajo autorización explícita.                                      |

No necesito Opus o Astra para ejecutar una suite de pruebas, recopilar un diff o redactar documentación rutinaria.

**Performance significa máxima capacidad donde genera valor, no máxima capacidad en todos los puestos.**

## **3. Mi equipo B — Efficiency**

Este sería mi equipo de uso cotidiano. Mantiene modelos modernos y responsabilidades equivalentes, pero favorece configuraciones con menor demanda esperada de recursos.

## **Master Orchestrator**

Claude Code

**Sonnet 5.5**

Medium

Codex CLI

**GPT-6.2 Sol**

Medium

Design Cell

**Technical Lead**

GPT-6.2 Sol

Medium

**Explorer**

Haiku 5.5

Low

Implementation Cell

**Builder**

Sonnet 5.5

Medium

**Documenter**

GPT-6 Luna

Low

Quality Cell

**Quality Lead**

GPT-6.1 Terra

Medium

**Reviewer**

GPT-6.2 Sol

High

**Security Reviewer**

GPT-6.1 Terra

High

**Test Repro Runner**

Haiku 5.5

Low

Delivery Cell

**Deliverer**

GPT-6 Luna

Low

9 responsabilidades · 5 modelos físicos · 2 proveedores · Master separado

Aquí no utilizaría Opus ni Astra por defecto, pero seguirían disponibles para escalamientos justificados.

Conservaría especialmente la capacidad del Reviewer. No tiene sentido ahorrar recursos durante la implementación si después no contamos con suficiente capacidad para detectar errores.

Ambos ejemplos respetan el máximo de dos puestos permanentes por modelo físico y la independencia entre Builder y roles de revisión. La carga del Master debe contabilizarse adicionalmente al planificar los recursos.

## **4. No utilizaría los nueve agentes en cada tarea**

Esta es una de las decisiones más importantes para controlar tokens, cuota y tiempo.

Los equipos oficiales son un catálogo de responsabilidades. El Master debe activar únicamente las células necesarias según la naturaleza y el riesgo del trabajo.

| Tipo de trabajo                 | Roles activados habitualmente                        | Perfil       |
| ------------------------------- | ---------------------------------------------------- | ------------ |
| Consulta técnica                | Master                                               | Efficiency   |
| Exploración de código           | Explorer                                             | Efficiency   |
| Corrección sencilla             | Builder, verificación proporcional                   | Efficiency   |
| Implementación de funcionalidad | Explorer, Builder, Reviewer                          | Efficiency   |
| Refactorización compleja        | Technical Lead, Builder, Reviewer, Test Repro Runner | Performance  |
| Autenticación y seguridad       | Technical Lead, Builder, Security Reviewer, Reviewer | Performance  |
| Migración de arquitectura       | Células de diseño, implementación y calidad          | Performance  |
| Preparación de release          | Quality Lead, Reviewer, Deliverer                    | Según riesgo |

Las responsabilidades obligatorias de revisión y seguridad seguirían aplicándose independientemente del perfil.

Si puedo resolver una consulta directamente desde el Master, no crearía un subagente. Delegar también tiene un costo: inicialización, transferencia de contexto, supervisión y consolidación de resultados.

## **5. Cómo haría dinámico el equipo**

No utilizaría cadenas estáticas del tipo «si falla Opus, utilizar Sonnet».

Cada modelo competiría nuevamente cuando exista una decisión de routing relevante.

**Solicitud del usuario**

Objetivo, alcance y criterios de aceptación

**Master Orchestrator**

Determina complejidad, riesgo y responsabilidades necesarias

Performance

Efficiency

**Evaluación en el momento del lanzamiento**

&#x20;Capacidad por rol

&#x20;Cuota disponible

&#x20;Esfuerzo soportado

&#x20;Contexto necesario

&#x20;Rendimiento histórico

&#x20;Herramientas disponibles

&#x20;Independencia

&#x20;Permisos y facturación

**Composición de la célula**

Modelo + proveedor + esfuerzo + agente + herramientas

**Execution Gate**

Validación y autorización efectiva

**Ejecución, verificación y telemetría**

Retroalimentación para decisiones futuras

El Master decide qué necesita. El selector determina qué configuración puede satisfacerlo. El Execution Gate determina si está autorizado a ejecutarse.

No mezclaría estas tres responsabilidades.

## **6. Cómo me adaptaría a las cuotas**

Utilizaría simultáneamente las ventanas de corto y largo plazo de cada proveedor, considerando cuándo se reinician, cuánto trabajo está comprometido y cuánto necesitaremos para completar y revisar las tareas.

No distribuiría el trabajo simplemente en función del proveedor que tenga el porcentaje restante más alto.

### **Simulador conceptual de adaptación**

Modifica las cuotas para visualizar cómo podría cambiar la distribución.

PerformanceEfficiency

**Claude Code**

Ventana de 5 horas

70%

Ventana semanal

40%

**Codex CLI**

Ventana de 5 horas

85%

Ventana semanal

65%

Distribución orientativa

Builder candidato

**GPT-6.2 Sol**

Reviewer candidato

**Sonnet 5.5**

La selección efectiva depende de aptitud, recursos comprometidos, permisos y alternativas compatibles.Restablecer simulaciónEjemplo simplificado. Utiliza el mínimo de las dos ventanas y una reserva ilustrativa del 10%. No reproduce el algoritmo actual de Kairo ni mide consumo real.

### **Política de recursos que utilizaría**

| Situación                    | Comportamiento                                                             |
| ---------------------------- | -------------------------------------------------------------------------- |
| Ambos proveedores saludables | Competencia por capacidad y eficiencia                                     |
| Claude con poca cuota        | Favorecer Codex y preservar recursos de Claude para el Master o revisiones |
| Codex con poca cuota         | Favorecer Claude y reservar Codex para revisión independiente              |
| Ventana corta agotada        | Considerar el próximo reset                                                |
| Ventana semanal reducida     | Reducir el ritmo de consumo sostenido                                      |
| Ambos proveedores limitados  | Reducir paralelismo y diferir trabajo no prioritario                       |
| Cuota desconocida            | No asumir disponibilidad ilimitada                                         |
| Sin recursos para revisar    | Mantener la tarea pendiente o no iniciarla si la revisión es obligatoria   |

Además, reservaría capacidad antes de iniciar una implementación para su revisión posterior. No tiene sentido utilizar toda la cuota disponible en construir algo que después no podemos verificar.

## **7. Cómo cambiaría entre modelos**

Utilizaría cuatro mecanismos diferentes.

01 · Adaptación de esfuerzo

Sol 6.2 High

Sol 6.2 Medium

Cuando menor esfuerzo sigue satisfaciendo la tarea.

02 · Sustitución de modelo

Opus 5.5

Sonnet 5.5

Cuando existe una alternativa suficiente dentro del proveedor.

03 · Cambio de proveedor

Sonnet 5.5

Sol 6.2

Cuando resulta más conveniente utilizar la capacidad de otra suscripción.

04 · Escalamiento

Terra 6.1

Astra 6.2

Cuando la complejidad o los resultados justifican mayor capacidad.

Ejemplos de sustitución, no cadenas estáticas ni equivalencias de rendimiento.

Pero cambiar de proveedor puede obligar a recomponer toda una célula.

Por ejemplo, si el Builder pasa de Claude a Codex, los roles de revisión independiente también deben reevaluarse. No basta con sustituir un único modelo.

### **Cuándo cambiar y cuándo conservar un modelo**

Cambiaría de modelo cuando se alcance un límite de cuota, exista una incompatibilidad de herramientas, se produzca un fallo sustancial o la tarea requiera otra capacidad.

Conservaría la sesión actual cuando el agente esté avanzando correctamente. Reiniciar un agente que ya comprende el código puede desperdiciar más contexto del que ahorraríamos utilizando un modelo inferior.

Tampoco cambiaría silenciosamente el modelo de la sesión del Master. Kairo podría recomendar un cambio, pero debe distinguir el modelo actual del recomendado.

## **8. Cómo optimizaría los tokens**

No utilizaría el número de tokens consumidos como única métrica.

| Estrategia                  | Beneficio                                              |
| --------------------------- | ------------------------------------------------------ |
| Progressive disclosure      | Cargar únicamente instrucciones y skills relevantes    |
| Engram                      | Recuperar decisiones sin reconstruir todo el historial |
| Contexto específico por rol | Evitar enviar el proyecto completo a cada agente       |
| Reutilización de sesiones   | Conservar conocimiento ya adquirido                    |
| CLI y JSON estructurado     | Reducir respuestas extensas innecesarias               |
| Pruebas focalizadas         | Evitar ejecutar suites completas repetidamente         |
| Delegación proporcional     | Evitar agentes redundantes                             |
| Revisión basada en diffs    | Limitar el contexto de verificación                    |
| Reintentos acotados         | Evitar bucles improductivos                            |
| Herramientas deterministas  | Resolver operaciones sin razonamiento adicional        |

Esta última estrategia es donde CLI-Anything puede complementar a Kairo.

Si una operación puede resolverse con Git, un script, una consulta SQL, una CLI especializada o un test automatizado, no debería requerir otro agente de razonamiento avanzado.

### **Mediría la eficiencia por tarea aceptada**

Ejemplo hipotético

**Modelo económico**

# **36k**

Tokens totales

3 intentos de 12k tokens

**Modelo superior**

# **20k**

Tokens totales

1 intento de 20k tokens

En este escenario, el modelo superior resulta más eficiente para completar la tarea.

No confundiría esos tokens con el consumo exacto de cuota de suscripción, que todavía no podemos atribuir de forma fiable por modelo.

## **9. Cómo definiría el selector ideal**

En lugar de hacer que todas las restricciones compitan mediante una fórmula única, distinguiría tres niveles.

| Nivel            | Qué evalúa                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------- |
| 1. Admisibilidad | Acceso, facturación, generación, permisos, herramientas, cuota y restricciones de seguridad |
| 2. Aptitud       | Capacidad suficiente para el rol, contexto, evidencia y esfuerzo                            |
| 3. Optimización  | Calidad, tokens, duración, reintentos, presión de cuota y diversificación                   |

Performance y Efficiency comparten los dos primeros niveles. Se diferencian principalmente en el tercero.

Para Efficiency reutilizaría los pisos de retención existentes del 90%, 85% y 80% según riesgo, siempre que se compruebe que la métrica utilizada es comparable entre candidatos. No son porcentajes acreditados de calidad real.

Si un candidato no satisface el piso, no debería ganar simplemente porque resulta económico.

Y si únicamente tenemos evidencia de un modelo en esfuerzo `max`, no afirmaría que posee la misma aptitud en `medium`.

## **10. Repositorios que investigaría para aprovechar código existente**

He buscado proyectos que resuelven problemas similares, especialmente mediante suscripciones y CLIs nativas.

[**Oh My OpenAgent**](https://github.com/code-yeongyu/oh-my-openagent?utm_source=chatgpt.com)

Es una de las referencias más interesantes para organizar categorías de trabajo, agentes especializados, niveles de esfuerzo y cadenas de alternativas. Su documentación también distingue los roles frecuentes de aquellos donde un modelo premium produce mayor valor.

Aprovecharía: clasificación de tareas, especialización, escalamiento y selección de configuraciones.

No copiaría literalmente sus modelos predeterminados ni sus fallbacks hacia APIs.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub+1



[**Clutch**](https://github.com/ellmos-ai/clutch?utm_source=chatgpt.com)

Router que documenta selección por complejidad, propósito, esfuerzo, disponibilidad, circuit breakers persistentes y aprendizaje a partir de ejecuciones.

Aprovecharía: evaluación adaptativa, persistencia de disponibilidad y aprendizaje del routing.

Requiere revisar cómo separa suscripciones de APIs y cómo acredita sus decisiones.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



[**Pragmatic Orchestration**](https://github.com/CodeAlive-AI/pragmatic-orchestration?utm_source=chatgpt.com)

Orquestación entre Claude Code y Codex mediante delegación supervisada y revisión independiente entre proveedores.

Aprovecharía: contratos de delegación, seguimiento de agentes y revisión cruzada.

Su modo de delegación contempla acceso amplio, por lo que no lo adoptaría sin revisar nuestro modelo de permisos.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



[**Orchestrator**](https://github.com/ryderderder/orchestrator?utm_source=chatgpt.com)

Proyecto pequeño que coordina suscripciones mediante las CLIs oficiales y anuncia routing consciente de cuota.

Aprovecharía: simplicidad del adaptador y gestión de sesiones de distintos proveedores.

No asumiría que sus garantías de gobernanza son equivalentes a las de Kairo.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



[**CodexBar**](https://github.com/steipete/CodexBar?utm_source=chatgpt.com)

Especializado en observación de cuotas, ventanas de uso y disponibilidad.

Aprovecharía: contratos de observabilidad, frescura, resets y tratamiento de estados desconocidos.

Es complementario a nuestro selector, no un sustituto.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



**[RouteLLM](https://github.com/lm-sys/RouteLLM?utm_source=chatgpt.com) y [LLMRouter](https://github.com/ulab-uiuc/LLMRouter?utm_source=chatgpt.com)**

Proyectos centrados en evaluar estrategias de routing y optimizar la relación entre calidad y costo.

Aprovecharía: metodología de evaluación, comparación de estrategias y aprendizaje basado en resultados.

Su enfoque de inferencia mediante APIs no coincide directamente con nuestras suscripciones.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub+1



[**CLI-Anything**](https://github.com/HKUDS/CLI-Anything?utm_source=chatgpt.com)

Amplía las capacidades operativas de los agentes mediante herramientas especializadas y descubrimiento de CLIs.

Aprovecharía: herramientas deterministas, preflight, skills y verificación programática.

Mi prioridad de investigación sería Oh My OpenAgent, Clutch y Pragmatic Orchestration. Son los que presentan mayor similitud conceptual con los problemas actuales de Kairo.

He revisado su documentación pública, pero no sus implementaciones completas ni sus suites de pruebas. Son candidatos de evaluación, no dependencias aprobadas.

## **11. Qué conservaría de nuestra arquitectura**

No empezaría otro proyecto.

| Componente                         | Decisión                             |
| ---------------------------------- | ------------------------------------ |
| Model Intelligence                 | Conservar y corregir                 |
| `buildAiTeam`                      | Reutilizar para Performance          |
| `buildEfficientTeam`               | Reutilizar para Efficiency           |
| Compositor compartido              | Conservar                            |
| Role Registry                      | Conservar                            |
| Gentle AI                          | Conservar como metodología           |
| Engram                             | Conservar como memoria               |
| Quota Pacing                       | Integrar correctamente               |
| Role Telemetry                     | Aprovechar datos existentes          |
| Execution Gate                     | Conservar como autoridad             |
| Standard Team estático             | Revisar su dependencia como fallback |
| Frontier basado en precio          | Reconsiderar su significado          |
| Clasificación automática por tarea | Fortalecer                           |
| Herramientas externas              | Incorporar selectivamente            |

## **12. Qué me falta conocer para llevar esta propuesta al código real**

Respetando lo que acordamos, no voy a darte todavía instrucciones de implementación para Claude.

Aunque tenemos suficiente información para diseñar el comportamiento deseado, todavía necesitamos comprobar:

- El estado posterior a la Unidad A de los rankings, especialmente Sonnet y Sol.
- La implementación completa y los consumidores de las restricciones Frontier.
- Qué telemetría histórica tenemos realmente disponible.
- Cómo se determina actualmente la complejidad de una tarea.
- Cómo se seleccionan skills, herramientas y agentes nativos.
- Cómo se reutilizan sesiones y se transfiere contexto.
- Cómo funcionan los mecanismos actuales de aprendizaje, escalamiento y reintentos.
- Qué partes de los repositorios investigados ya existen en Kairo y cuáles aportarían algo verdaderamente nuevo.

Tampoco tenemos evidencia suficiente para declarar que las configuraciones de los dos equipos que propuse están cualificadas. Los últimos resultados reales siguen siendo nueve puestos provisionales y cero recomendados.

## **13. Mi visión final de Kairo**

No quiero que Kairo sea simplemente un router de modelos. Quiero que sea un sistema operativo de ingeniería agéntica.

# **KAIRO RUNTIME**

Agentic Engineering Runtime

**Master Orchestrator**

Objective · Planning · Coordination

**Performance**

Capacity optimized

**Efficiency**

Resource optimized

**Design Cell**

**Implementation Cell**

**Quality Cell**

**Delivery Cell**

**Adaptive Intelligence**

Models · Effort · Quotas · Context · Capabilities

**Execution & Governance**

Authorization · Isolation · Independence

**Claude Code**

Native subscription

**Codex CLI**

Native subscription

Gentle AI

Engram

External Tools

**Continuous Feedback**

Success · Tokens · Duration · Rework · Learning

**Utilizaría Efficiency como equipo predeterminado, Performance cuando la complejidad lo justifique y los modelos premium como recursos estratégicos, no como trabajadores universales.**

El mayor éxito de Kairo no sería conseguir que Astra, Opus o Sonnet realicen más tareas. Sería conseguir que cada tarea reciba exactamente la inteligencia, herramientas, contexto y recursos que necesita, sin desperdiciar nuestras suscripciones ni comprometer la calidad final.
