import { InstanceBase, InstanceStatus, runEntrypoint } from '@companion-module/base'
import { upgradeScripts } from './upgrade.js'

import { io } from 'socket.io-client'

const SCORE_APP_EVENTS = {
	SCORE_EVENT: 'score-event',
}
const SCORE_APP_TYPES = {
	SIREN: 'siren',
	SHOTCLOCK: 'shotclock',
	RULEBREAKER: 'rulebreaker',
	TORWAND_TIMER: 'torwand-timer',
}

class WebsocketInstance extends InstanceBase {
	isInitialized = false

	urlRegex = new RegExp(/^https?:\/\/[\w-]+(\.[\w-]+)*(:[0-9]+)?\/?(\/[.\w-]*)*$/)

	isConnected = false
	socket = null
	joinedRooms = new Set()

	async init(config) {
		this.config = config

		const url = this.config.url
		this.logMessage(`URL: ${url}`, 'debug')
		if (!url || !url.trim().match(this.urlRegex)) {
			this.updateStatus(InstanceStatus.BadConfig, `Socket.IO URL is not defined or invalid`)
			return
		}

		this.joinedRooms.add('score-app')

		this.initWebSocket()
		this.setupWebSocketConnectionListener()
		this.setupWebSocketListener()
		this.isInitialized = true

		this.updateVariables()
		this.subscribeFeedbacks()
	}

	async destroy() {
		this.isInitialized = false
		this.leaveAllRooms()
		this.socket.disconnect()
		this.isConnected = false
	}

	async configUpdated(config) {
		const oldconfig = { ...this.config }

		this.config = config

		if (oldconfig['url'] !== config['url']) this.initWebSocket()
	}

	updateVariables(callerId = null) {
		let variables = new Set()

		let variableDefinitions = [
			{ name: 'Timestamp when last data was received', variableId: 'lastDataReceived' },
			{ name: 'Socket.IO connection status', variableId: 'connectionStatus' },
			{ name: 'Timestamp from latest siren event', variableId: 'dataSiren' },
			{ name: 'Timestamp from latest shotclock siren event', variableId: 'dataShotclockSiren' },
			{ name: 'Shortclock State -> stopped, running, null', variableId: 'dataShotclockState' },
			{ name: 'Timestamp from 5 seconds shotclock countdown event', variableId: 'dataShotclockFiveSeconds' },
			{ name: 'Active Rulebreaker', variableId: 'dataActiveRuleBreaker' },
			{ name: 'Active Rulebreaker Home/Away Side', variableId: 'dataActiveRuleBreakerSide' },
			{ name: 'Timestamp from latest rulebreaker end event', variableId: 'dataLatestRuleBreakerEndTimestamp' },
			{ name: 'Timestamp from latest torwand timer start event', variableId: 'dataTorwandTimerStart' },
			{ name: 'Timestamp from latest torwand timer end event', variableId: 'dataTorwandTimerEnd' },
		]
		variables.forEach((variable) => {
			variableDefinitions.push({
				name: variable,
				variableId: variable,
			})
		})
		this.setVariableDefinitions(variableDefinitions)
	}

	initWebSocket = () => {
		const rawUrl = this.config.url
		if (!rawUrl || !rawUrl.trim().match(this.urlRegex)) {
			this.updateStatus(InstanceStatus.BadConfig, `Socket.IO URL is not defined or invalid`)
			return
		}

		const parsed = new URL(rawUrl.trim())
		const url = `${parsed.protocol}//${parsed.host}`
		const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : null

		this.socket = io(url, {
			withCredentials: true,
			autoConnect: false,
			...(path ? { path } : {}),
		})

		this.socket.connect()
		this.isConnected = true
	}

	joinRoom = (room) => {
		if (!this.isConnected) {
			this.logMessage('Socket IO is not connected. Please connect first.', 'debug')
			return
		}
		this.socket.emit('join-room', room)
		this.joinedRooms.add(room)
		this.logMessage(`Joined room "${room}".`, 'debug')
	}

	leaveAllRooms = () => {
		if (!this.isConnected) {
			this.logMessage('Socket IO is not connected. Please connect first.', 'debug')
			return
		}

		const roomCount = this.joinedRooms.size

		this.joinedRooms.forEach((room) => leaveRoom(room))
		this.joinedRooms.clear()

		this.logMessage(`Left all ${roomCount} joined rooms.`, 'debug')
	}

	leaveRoom = (room) => {
		if (!this.isConnected) {
			this.logMessage('Socket IO is not connected. Please connect first.', 'debug')
			return
		}

		this.socket.emit('leave-room', room)
		this.joinedRooms.delete(room)
		this.logMessage(`Left room "${room}".`, 'debug')
	}

	setupWebSocketConnectionListener() {
		this.socket.on('connect', () => {
			this.updateStatus(InstanceStatus.Ok)
			this.setVariableValues({ connectionStatus: 'Connected' })
			this.logMessage('Connected to websocket server', 'debug')
			this.joinedRooms.forEach((room) => this.joinRoom(room))
		})
		this.socket.on('disconnect', () => {
			this.updateStatus(InstanceStatus.Disconnected, `Connection disconnected`)
			this.setVariableValues({ connectionStatus: 'Disconnected' })
			this.logMessage('Disconnected from websocket server', 'debug')
		})

		this.socket.io.on('reconnect_attempt', () =>
			this.logMessage('Attempting to reconnect to websocket server', 'debug'),
		)
		this.socket.io.on('reconnect_failed', () => this.logMessage('Failed to reconnect to websocket server', 'error'))
		this.socket.on('error', () => this.logMessage('Error occurred in websocket server', 'error'))
	}

	setupWebSocketListener() {
		this.logMessage('Setup web socket listener', 'debug')
		this.socket.onAny((data) => this.handleSocketIoMessage(data))
	}

	handleSocketIoMessage(message) {
		this.logMessage(`Message received: ${message}`, 'debug')
		this.setVariableValues({ lastDataReceived: Date.now() })

		try {
			const { event, type, data } = JSON.parse(message)

			this.logMessage(`Socket Event received: ${event}`, 'debug')
			this.logMessage(`Socket Type received: ${type}`, 'debug')

			if (event === SCORE_APP_EVENTS.SCORE_EVENT) {
				switch (type) {
					case SCORE_APP_TYPES.SIREN:
						this.logMessage(`Set dataSiren to ${Date.now()}`, 'debug')
						this.setVariableValues({ dataSiren: Date.now() })
						break
					case SCORE_APP_TYPES.SHOTCLOCK:
						this.logMessage(`Set dataShotclockSiren to ${Date.now()}`, 'debug')

						if ('end' in data) {
							this.setVariableValues({ dataShotclockSiren: Date.now(), dataShotclockState: null })
						}

						if ('state' in data) {
							this.setVariableValues({ dataShotclockState: data.state })
						}

						if ('fiveSeconds' in data) {
							this.setVariableValues({ dataShotclockFiveSeconds: Date.now() })
						}

						break
					case SCORE_APP_TYPES.RULEBREAKER:
						this.logMessage(`Set dataRuleBreaker to ${JSON.stringify(data)}`, 'debug')
						this.setVariableValues({
							dataActiveRuleBreaker: data.rulebreaker ?? null,
							dataLatestRuleBreakerEndTimestamp: data.end ?? null,
							dataActiveRuleBreakerSide: data.side ?? null,
						})
						break
					case SCORE_APP_TYPES.TORWAND_TIMER:
						this.logMessage(`Torwand timer event ${JSON.stringify(data)}`, 'debug')

						if ('end' in data) {
							this.setVariableValues({ dataTorwandTimerEnd: Date.now() })
						}

						if (data.state === 'running') {
							this.setVariableValues({ dataTorwandTimerStart: Date.now() })
						}

						break
					default:
						this.logMessage(`Event type ${type} not defined.`, 'error')
				}

				return
			}
		} catch (error) {
			this.logMessage(`Error parsing message: ${error}`, 'error')
			return
		}
	}

	logMessage = (message, level = 'debug') => {
		if (this.config.debug_messages) {
			this.log(level, message)
		}
	}

	getConfigFields() {
		return [
			{
				type: 'static-text',
				id: 'info',
				width: 12,
				label: 'Information',
				value:
					"<strong>PLEASE READ THIS!</strong> Generic modules is only for use with custom applications. If you use this module to control a device or software on the market that more than you are using, <strong>PLEASE let us know</strong> about this software, so we can make a proper module for it. If we already support this and you use this to trigger a feature our module doesn't support, please let us know. We want companion to be as easy as possible to use for anyone.",
			},
			{
				type: 'textinput',
				id: 'url',
				label: 'Target URL',
				tooltip: 'The URL of the Socket.IO server (https://domain[:port][/path])',
				width: 12,
			},
			{
				type: 'checkbox',
				id: 'debug_messages',
				label: 'Debug messages',
				tooltip: 'Log incomming and outcomming messages',
				width: 6,
			},
		]
	}
}

runEntrypoint(WebsocketInstance, upgradeScripts)
