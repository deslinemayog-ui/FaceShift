/**
 * FaceShiftVirtualCam.cpp — Windows 64-bit DirectShow Virtual Camera Filter ("FaceShift Camera")
 *
 * Registers "FaceShift Camera" under CLSID_VideoInputDeviceCategory
 * ({860BB310-5D01-11D0-BD3B-00A0C911CE86}) in both HKCU\Software\Classes and HKLM\Software\Classes
 * so Chrome, Edge, Zoom, Google Meet, Microsoft Teams, Discord, and OBS recognize
 * "FaceShift Camera" as a native video capture device on Windows 10 & Windows 11.
 *
 * Reads live 1280x720 @ 30fps frames from Windows Shared Memory ("Local\\DecartVCamFrames")
 * written by FaceShift's frame_bridge.node.
 */

#define INITGUID
#define STRSAFE_NO_DEPRECATE
#include <windows.h>
#include <dshow.h>
#include <dvdmedia.h>
#include <cstdint>
#include <cstring>
#include <atomic>

// {8E14549A-DB61-4309-AFA1-3578E927E933}
DEFINE_GUID(CLSID_FaceShiftVirtualCam,
    0x8e14549a, 0xdb61, 0x4309, 0xaf, 0xa1, 0x35, 0x78, 0xe9, 0x27, 0xe9, 0x33);

static HINSTANCE g_hInst = nullptr;
static std::atomic<long> g_dllRefCount{0};

static constexpr const wchar_t* FILTER_NAME = L"FaceShift Camera";
static constexpr const wchar_t* FILTER_CLSID_STR = L"{8E14549A-DB61-4309-AFA1-3578E927E933}";
static constexpr const wchar_t* VCAM_CATEGORY_STR = L"{860BB310-5D01-11D0-BD3B-00A0C911CE86}";

static constexpr const wchar_t* SHM_NAME = L"Local\\DecartVCamFrames";
static constexpr const wchar_t* MUTEX_NAME = L"Local\\DecartVCamMutex";
static constexpr uint32_t SHM_MAGIC = 0xDECA4700;
static constexpr size_t SHM_HEADER_SIZE = 32;

#pragma pack(push, 1)
struct ShmFrameHeader {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t frame_counter;
    uint32_t format; // 0 = BGRA
    uint32_t reserved[3];
};
#pragma pack(pop)

static constexpr int DEFAULT_WIDTH = 1280;
static constexpr int DEFAULT_HEIGHT = 720;
static constexpr REFERENCE_TIME DEFAULT_FRAME_INTERVAL = 333333; // 30 FPS (100ns units)

static void FreeMediaTypeFields(AM_MEDIA_TYPE& mt) {
    if (mt.cbFormat != 0 && mt.pbFormat != nullptr) {
        CoTaskMemFree(mt.pbFormat);
        mt.cbFormat = 0;
        mt.pbFormat = nullptr;
    }
    if (mt.pUnk != nullptr) {
        mt.pUnk->Release();
        mt.pUnk = nullptr;
    }
}

static void DeleteMediaTypePtr(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return;
    FreeMediaTypeFields(*pmt);
    CoTaskMemFree(pmt);
}

static HRESULT CopyMediaTypeFields(AM_MEDIA_TYPE* pDst, const AM_MEDIA_TYPE* pSrc) {
    if (!pDst || !pSrc) return E_POINTER;
    *pDst = *pSrc;
    pDst->pUnk = nullptr;
    if (pSrc->cbFormat > 0 && pSrc->pbFormat != nullptr) {
        pDst->pbFormat = static_cast<BYTE*>(CoTaskMemAlloc(pSrc->cbFormat));
        if (!pDst->pbFormat) {
            pDst->cbFormat = 0;
            return E_OUTOFMEMORY;
        }
        memcpy(pDst->pbFormat, pSrc->pbFormat, pSrc->cbFormat);
    } else {
        pDst->cbFormat = 0;
        pDst->pbFormat = nullptr;
    }
    return S_OK;
}

static void InitRgb24MediaType(AM_MEDIA_TYPE* pmt, int width = DEFAULT_WIDTH, int height = DEFAULT_HEIGHT) {
    memset(pmt, 0, sizeof(AM_MEDIA_TYPE));
    pmt->majortype = MEDIATYPE_Video;
    pmt->subtype = MEDIASUBTYPE_RGB24;
    pmt->bFixedSizeSamples = TRUE;
    pmt->bTemporalCompression = FALSE;
    pmt->lSampleSize = width * height * 3;
    pmt->formattype = FORMAT_VideoInfo;
    pmt->cbFormat = sizeof(VIDEOINFOHEADER);
    pmt->pbFormat = static_cast<BYTE*>(CoTaskMemAlloc(sizeof(VIDEOINFOHEADER)));
    if (pmt->pbFormat) {
        memset(pmt->pbFormat, 0, sizeof(VIDEOINFOHEADER));
        auto* vih = reinterpret_cast<VIDEOINFOHEADER*>(pmt->pbFormat);
        vih->AvgTimePerFrame = DEFAULT_FRAME_INTERVAL;
        vih->dwBitRate = width * height * 3 * 8 * 30;
        SetRect(&vih->rcSource, 0, 0, width, height);
        SetRect(&vih->rcTarget, 0, 0, width, height);
        vih->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        vih->bmiHeader.biWidth = width;
        vih->bmiHeader.biHeight = height; // Positive = standard bottom-up DIB
        vih->bmiHeader.biPlanes = 1;
        vih->bmiHeader.biBitCount = 24;
        vih->bmiHeader.biCompression = BI_RGB;
        vih->bmiHeader.biSizeImage = width * height * 3;
    }
}

class CFaceShiftFilter;

// ============================================================================
// IEnumMediaTypes Implementation
// ============================================================================
class CFaceShiftEnumMediaTypes : public IEnumMediaTypes {
public:
    explicit CFaceShiftEnumMediaTypes(ULONG pos = 0) : refCount_(1), pos_(pos) {
        g_dllRefCount++;
    }
    virtual ~CFaceShiftEnumMediaTypes() { g_dllRefCount--; }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumMediaTypes) {
            *ppv = static_cast<IEnumMediaTypes*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refCount_); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG r = InterlockedDecrement(&refCount_);
        if (r == 0) delete this;
        return r;
    }

    STDMETHODIMP Next(ULONG cMediaTypes, AM_MEDIA_TYPE** ppMediaTypes, ULONG* pcFetched) override {
        if (!ppMediaTypes) return E_POINTER;
        if (cMediaTypes == 0) return E_INVALIDARG;
        ULONG fetched = 0;
        while (fetched < cMediaTypes && pos_ < 1) {
            AM_MEDIA_TYPE* pmt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
            if (!pmt) break;
            InitRgb24MediaType(pmt);
            ppMediaTypes[fetched++] = pmt;
            pos_++;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cMediaTypes) ? S_OK : S_FALSE;
    }
    STDMETHODIMP Skip(ULONG cMediaTypes) override {
        pos_ += cMediaTypes;
        return (pos_ <= 1) ? S_OK : S_FALSE;
    }
    STDMETHODIMP Reset() override {
        pos_ = 0;
        return S_OK;
    }
    STDMETHODIMP Clone(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new CFaceShiftEnumMediaTypes(pos_);
        return S_OK;
    }

private:
    long refCount_;
    ULONG pos_;
};

// ============================================================================
// Output Capture Pin Implementation
// ============================================================================
class CFaceShiftPin : public IPin, public IAMStreamConfig, public IKsPropertySet, public IQualityControl {
public:
    explicit CFaceShiftPin(CFaceShiftFilter* parent);
    virtual ~CFaceShiftPin();

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    STDMETHODIMP_(ULONG) AddRef() override;
    STDMETHODIMP_(ULONG) Release() override;

    // IPin
    STDMETHODIMP Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) override;
    STDMETHODIMP ReceiveConnection(IPin* pConnector, const AM_MEDIA_TYPE* pmt) override { return E_UNEXPECTED; }
    STDMETHODIMP Disconnect() override;
    STDMETHODIMP ConnectedTo(IPin** pPin) override;
    STDMETHODIMP ConnectionMediaType(AM_MEDIA_TYPE* pmt) override;
    STDMETHODIMP QueryPinInfo(PIN_INFO* pInfo) override;
    STDMETHODIMP QueryDirection(PIN_DIRECTION* pPinDir) override {
        if (!pPinDir) return E_POINTER;
        *pPinDir = PINDIR_OUTPUT;
        return S_OK;
    }
    STDMETHODIMP QueryId(LPWSTR* Id) override {
        if (!Id) return E_POINTER;
        *Id = static_cast<LPWSTR>(CoTaskMemAlloc(16 * sizeof(wchar_t)));
        if (!*Id) return E_OUTOFMEMORY;
        wcscpy_s(*Id, 16, L"Capture");
        return S_OK;
    }
    STDMETHODIMP QueryAccept(const AM_MEDIA_TYPE* pmt) override;
    STDMETHODIMP EnumMediaTypes(IEnumMediaTypes** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new CFaceShiftEnumMediaTypes(0);
        return S_OK;
    }
    STDMETHODIMP QueryInternalConnections(IPin** apPin, ULONG* nPin) override { return E_NOTIMPL; }
    STDMETHODIMP EndOfStream() override { return S_OK; }
    STDMETHODIMP BeginFlush() override { return S_OK; }
    STDMETHODIMP EndFlush() override { return S_OK; }
    STDMETHODIMP NewSegment(REFERENCE_TIME tStart, REFERENCE_TIME tStop, double dRate) override { return S_OK; }

    // IAMStreamConfig
    STDMETHODIMP SetFormat(AM_MEDIA_TYPE* pmt) override;
    STDMETHODIMP GetFormat(AM_MEDIA_TYPE** ppmt) override;
    STDMETHODIMP GetNumberOfCapabilities(int* piCount, int* piSize) override {
        if (!piCount || !piSize) return E_POINTER;
        *piCount = 1;
        *piSize = sizeof(VIDEO_STREAM_CONFIG_CAPS);
        return S_OK;
    }
    STDMETHODIMP GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) override;

    // IKsPropertySet
    STDMETHODIMP Set(REFGUID guidPropSet, DWORD dwPropID, LPVOID pInstanceData, DWORD cbInstanceData, LPVOID pPropData, DWORD cbPropData) override {
        return E_NOTIMPL;
    }
    STDMETHODIMP Get(REFGUID guidPropSet, DWORD dwPropID, LPVOID pInstanceData, DWORD cbInstanceData, LPVOID pPropData, DWORD cbPropData, DWORD* pcbReturned) override {
        if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
        if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
        if (pPropData == nullptr && pcbReturned == nullptr) return E_POINTER;
        if (pcbReturned) *pcbReturned = sizeof(GUID);
        if (pPropData == nullptr) return S_OK;
        if (cbPropData < sizeof(GUID)) return E_UNEXPECTED;
        *reinterpret_cast<GUID*>(pPropData) = PIN_CATEGORY_CAPTURE;
        return S_OK;
    }
    STDMETHODIMP QuerySupported(REFGUID guidPropSet, DWORD dwPropID, DWORD* pTypeSupport) override {
        if (guidPropSet != AMPROPSETID_Pin) return E_PROP_SET_UNSUPPORTED;
        if (dwPropID != AMPROPERTY_PIN_CATEGORY) return E_PROP_ID_UNSUPPORTED;
        if (pTypeSupport) *pTypeSupport = KSPROPERTY_SUPPORT_GET;
        return S_OK;
    }

    // IQualityControl
    STDMETHODIMP Notify(IBaseFilter* pSelf, Quality q) override { return S_OK; }
    STDMETHODIMP SetSink(IQualityControl* piqc) override { return S_OK; }

    // Streaming lifecycle
    HRESULT StartStreaming();
    HRESULT StopStreaming();

private:
    static DWORD WINAPI StreamThreadProc(LPVOID lpParam);
    void RunStreamLoop();
    void FillFrameBuffer(BYTE* pDst, int dstW, int dstH, bool bottomUp);

    CFaceShiftFilter* parent_;
    IPin* connectedPin_ = nullptr;
    IMemInputPin* memInputPin_ = nullptr;
    IMemAllocator* allocator_ = nullptr;
    AM_MEDIA_TYPE currentMt_;
    std::atomic<bool> streaming_{false};
    HANDLE threadHandle_ = nullptr;
};

// ============================================================================
// IEnumPins Implementation
// ============================================================================
class CFaceShiftEnumPins : public IEnumPins {
public:
    CFaceShiftEnumPins(CFaceShiftPin* pin, ULONG pos = 0) : refCount_(1), pin_(pin), pos_(pos) {
        if (pin_) pin_->AddRef();
        g_dllRefCount++;
    }
    virtual ~CFaceShiftEnumPins() {
        if (pin_) pin_->Release();
        g_dllRefCount--;
    }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumPins) {
            *ppv = static_cast<IEnumPins*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refCount_); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG r = InterlockedDecrement(&refCount_);
        if (r == 0) delete this;
        return r;
    }

    STDMETHODIMP Next(ULONG cPins, IPin** ppPins, ULONG* pcFetched) override {
        if (!ppPins) return E_POINTER;
        ULONG fetched = 0;
        if (pos_ == 0 && cPins >= 1 && pin_) {
            ppPins[0] = static_cast<IPin*>(pin_);
            pin_->AddRef();
            fetched = 1;
            pos_ = 1;
        }
        if (pcFetched) *pcFetched = fetched;
        return (fetched == cPins) ? S_OK : S_FALSE;
    }
    STDMETHODIMP Skip(ULONG cPins) override {
        pos_ += cPins;
        return (pos_ <= 1) ? S_OK : S_FALSE;
    }
    STDMETHODIMP Reset() override {
        pos_ = 0;
        return S_OK;
    }
    STDMETHODIMP Clone(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new CFaceShiftEnumPins(pin_, pos_);
        return S_OK;
    }

private:
    long refCount_;
    CFaceShiftPin* pin_;
    ULONG pos_;
};

// ============================================================================
// Capture Filter Implementation (IBaseFilter)
// ============================================================================
class CFaceShiftFilter : public IBaseFilter, public IAMFilterMiscFlags {
public:
    CFaceShiftFilter() : refCount_(1), state_(State_Stopped), graph_(nullptr), clock_(nullptr) {
        InitializeCriticalSection(&cs_);
        pin_ = new CFaceShiftPin(this);
        g_dllRefCount++;
    }
    virtual ~CFaceShiftFilter() {
        pin_->StopStreaming();
        delete pin_;
        if (clock_) clock_->Release();
        DeleteCriticalSection(&cs_);
        g_dllRefCount--;
    }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IPersist || riid == IID_IMediaFilter || riid == IID_IBaseFilter) {
            *ppv = static_cast<IBaseFilter*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAMFilterMiscFlags) {
            *ppv = static_cast<IAMFilterMiscFlags*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAMStreamConfig || riid == IID_IKsPropertySet) {
            return pin_->QueryInterface(riid, ppv);
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refCount_); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG r = InterlockedDecrement(&refCount_);
        if (r == 0) delete this;
        return r;
    }

    // IPersist
    STDMETHODIMP GetClassID(CLSID* pClsID) override {
        if (!pClsID) return E_POINTER;
        *pClsID = CLSID_FaceShiftVirtualCam;
        return S_OK;
    }

    // IMediaFilter
    STDMETHODIMP Stop() override {
        EnterCriticalSection(&cs_);
        pin_->StopStreaming();
        state_ = State_Stopped;
        LeaveCriticalSection(&cs_);
        return S_OK;
    }
    STDMETHODIMP Pause() override {
        EnterCriticalSection(&cs_);
        if (state_ == State_Stopped) {
            pin_->StartStreaming();
        }
        state_ = State_Paused;
        LeaveCriticalSection(&cs_);
        return S_OK;
    }
    STDMETHODIMP Run(REFERENCE_TIME tStart) override {
        EnterCriticalSection(&cs_);
        if (state_ == State_Stopped) {
            pin_->StartStreaming();
        }
        state_ = State_Running;
        LeaveCriticalSection(&cs_);
        return S_OK;
    }
    STDMETHODIMP GetState(DWORD dwMilliSecsTimeout, FILTER_STATE* State) override {
        if (!State) return E_POINTER;
        *State = state_;
        return (*State == State_Paused) ? VFW_S_CANT_CUE : S_OK;
    }
    STDMETHODIMP SetSyncSource(IReferenceClock* pClock) override {
        EnterCriticalSection(&cs_);
        if (clock_) clock_->Release();
        clock_ = pClock;
        if (clock_) clock_->AddRef();
        LeaveCriticalSection(&cs_);
        return S_OK;
    }
    STDMETHODIMP GetSyncSource(IReferenceClock** pClock) override {
        if (!pClock) return E_POINTER;
        EnterCriticalSection(&cs_);
        *pClock = clock_;
        if (clock_) clock_->AddRef();
        LeaveCriticalSection(&cs_);
        return S_OK;
    }

    // IBaseFilter
    STDMETHODIMP EnumPins(IEnumPins** ppEnum) override {
        if (!ppEnum) return E_POINTER;
        *ppEnum = new CFaceShiftEnumPins(pin_, 0);
        return S_OK;
    }
    STDMETHODIMP FindPin(LPCWSTR Id, IPin** ppPin) override {
        if (!ppPin) return E_POINTER;
        if (Id && wcscmp(Id, L"Capture") == 0) {
            *ppPin = static_cast<IPin*>(pin_);
            pin_->AddRef();
            return S_OK;
        }
        *ppPin = nullptr;
        return VFW_E_NOT_FOUND;
    }
    STDMETHODIMP QueryFilterInfo(FILTER_INFO* pInfo) override {
        if (!pInfo) return E_POINTER;
        wcsncpy_s(pInfo->achName, MAX_FILTER_NAME, FILTER_NAME, _TRUNCATE);
        pInfo->pGraph = graph_;
        if (graph_) graph_->AddRef();
        return S_OK;
    }
    STDMETHODIMP JoinFilterGraph(IFilterGraph* pGraph, LPCWSTR pName) override {
        EnterCriticalSection(&cs_);
        graph_ = pGraph;
        LeaveCriticalSection(&cs_);
        return S_OK;
    }
    STDMETHODIMP QueryVendorInfo(LPWSTR* pVendorInfo) override { return E_NOTIMPL; }

    // IAMFilterMiscFlags
    STDMETHODIMP_(ULONG) GetMiscFlags() override { return AM_FILTER_MISC_FLAGS_IS_SOURCE; }

private:
    long refCount_;
    CRITICAL_SECTION cs_;
    FILTER_STATE state_;
    IFilterGraph* graph_;
    IReferenceClock* clock_;
    CFaceShiftPin* pin_;
};

// ============================================================================
// CFaceShiftPin Method Definitions
// ============================================================================
CFaceShiftPin::CFaceShiftPin(CFaceShiftFilter* parent) : parent_(parent) {
    InitRgb24MediaType(&currentMt_);
}

CFaceShiftPin::~CFaceShiftPin() {
    StopStreaming();
    Disconnect();
    FreeMediaTypeFields(currentMt_);
}

STDMETHODIMP CFaceShiftPin::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IPin) {
        *ppv = static_cast<IPin*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IAMStreamConfig) {
        *ppv = static_cast<IAMStreamConfig*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IKsPropertySet) {
        *ppv = static_cast<IKsPropertySet*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IQualityControl) {
        *ppv = static_cast<IQualityControl*>(this);
        AddRef();
        return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
}

STDMETHODIMP_(ULONG) CFaceShiftPin::AddRef() { return parent_->AddRef(); }
STDMETHODIMP_(ULONG) CFaceShiftPin::Release() { return parent_->Release(); }

STDMETHODIMP CFaceShiftPin::QueryAccept(const AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    if (pmt->majortype != MEDIATYPE_Video) return S_FALSE;
    if (pmt->subtype != MEDIASUBTYPE_RGB24) return S_FALSE;
    if (pmt->formattype != FORMAT_VideoInfo || !pmt->pbFormat || pmt->cbFormat < sizeof(VIDEOINFOHEADER)) {
        return S_FALSE;
    }
    auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(pmt->pbFormat);
    if (vih->bmiHeader.biBitCount != 24) return S_FALSE;
    if (vih->bmiHeader.biWidth <= 0 || abs(vih->bmiHeader.biHeight) <= 0) return S_FALSE;
    return S_OK;
}

STDMETHODIMP CFaceShiftPin::Connect(IPin* pReceivePin, const AM_MEDIA_TYPE* pmt) {
    if (!pReceivePin) return E_POINTER;
    if (connectedPin_) return VFW_E_ALREADY_CONNECTED;

    static const GUID kNullGuid = {0, 0, 0, {0, 0, 0, 0, 0, 0, 0, 0}};
    if (pmt && pmt->majortype != kNullGuid) {
        if (QueryAccept(pmt) != S_OK) return VFW_E_TYPE_NOT_ACCEPTED;
        FreeMediaTypeFields(currentMt_);
        CopyMediaTypeFields(&currentMt_, pmt);
    }

    HRESULT hr = pReceivePin->ReceiveConnection(static_cast<IPin*>(this), &currentMt_);
    if (FAILED(hr)) {
        InitRgb24MediaType(&currentMt_);
        hr = pReceivePin->ReceiveConnection(static_cast<IPin*>(this), &currentMt_);
        if (FAILED(hr)) return hr;
    }

    hr = pReceivePin->QueryInterface(IID_IMemInputPin, reinterpret_cast<void**>(&memInputPin_));
    if (FAILED(hr) || !memInputPin_) {
        pReceivePin->Disconnect();
        return VFW_E_NO_TRANSPORT;
    }

    hr = memInputPin_->GetAllocator(&allocator_);
    if (FAILED(hr) || !allocator_) {
        hr = CoCreateInstance(CLSID_MemoryAllocator, nullptr, CLSCTX_INPROC_SERVER, IID_IMemAllocator, reinterpret_cast<void**>(&allocator_));
        if (FAILED(hr) || !allocator_) {
            memInputPin_->Release();
            memInputPin_ = nullptr;
            pReceivePin->Disconnect();
            return VFW_E_NO_ALLOCATOR;
        }
    }

    ALLOCATOR_PROPERTIES props = {};
    props.cBuffers = 4;
    props.cbBuffer = currentMt_.lSampleSize ? currentMt_.lSampleSize : (DEFAULT_WIDTH * DEFAULT_HEIGHT * 3);
    props.cbAlign = 4;
    props.cbPrefix = 0;

    ALLOCATOR_PROPERTIES actual = {};
    hr = allocator_->SetProperties(&props, &actual);
    if (FAILED(hr)) {
        allocator_->Release();
        allocator_ = nullptr;
        memInputPin_->Release();
        memInputPin_ = nullptr;
        pReceivePin->Disconnect();
        return hr;
    }

    memInputPin_->NotifyAllocator(allocator_, FALSE);
    connectedPin_ = pReceivePin;
    connectedPin_->AddRef();
    return S_OK;
}

STDMETHODIMP CFaceShiftPin::Disconnect() {
    StopStreaming();
    if (allocator_) {
        allocator_->Decommit();
        allocator_->Release();
        allocator_ = nullptr;
    }
    if (memInputPin_) {
        memInputPin_->Release();
        memInputPin_ = nullptr;
    }
    if (connectedPin_) {
        connectedPin_->Release();
        connectedPin_ = nullptr;
    }
    return S_OK;
}

STDMETHODIMP CFaceShiftPin::ConnectedTo(IPin** pPin) {
    if (!pPin) return E_POINTER;
    *pPin = connectedPin_;
    if (connectedPin_) {
        connectedPin_->AddRef();
        return S_OK;
    }
    return VFW_E_NOT_CONNECTED;
}

STDMETHODIMP CFaceShiftPin::ConnectionMediaType(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    if (!connectedPin_) return VFW_E_NOT_CONNECTED;
    return CopyMediaTypeFields(pmt, &currentMt_);
}

STDMETHODIMP CFaceShiftPin::QueryPinInfo(PIN_INFO* pInfo) {
    if (!pInfo) return E_POINTER;
    pInfo->pFilter = static_cast<IBaseFilter*>(parent_);
    if (parent_) parent_->AddRef();
    pInfo->dir = PINDIR_OUTPUT;
    wcscpy_s(pInfo->achName, MAX_PIN_NAME, L"Capture");
    return S_OK;
}

STDMETHODIMP CFaceShiftPin::SetFormat(AM_MEDIA_TYPE* pmt) {
    if (!pmt) return E_POINTER;
    if (QueryAccept(pmt) != S_OK) return VFW_E_INVALIDMEDIATYPE;
    FreeMediaTypeFields(currentMt_);
    return CopyMediaTypeFields(&currentMt_, pmt);
}

STDMETHODIMP CFaceShiftPin::GetFormat(AM_MEDIA_TYPE** ppmt) {
    if (!ppmt) return E_POINTER;
    *ppmt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
    if (!*ppmt) return E_OUTOFMEMORY;
    return CopyMediaTypeFields(*ppmt, &currentMt_);
}

STDMETHODIMP CFaceShiftPin::GetStreamCaps(int iIndex, AM_MEDIA_TYPE** ppmt, BYTE* pSCC) {
    if (!ppmt || !pSCC) return E_POINTER;
    if (iIndex < 0) return E_INVALIDARG;
    if (iIndex > 0) return S_FALSE;

    *ppmt = static_cast<AM_MEDIA_TYPE*>(CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE)));
    if (!*ppmt) return E_OUTOFMEMORY;
    InitRgb24MediaType(*ppmt, DEFAULT_WIDTH, DEFAULT_HEIGHT);

    auto* caps = reinterpret_cast<VIDEO_STREAM_CONFIG_CAPS*>(pSCC);
    memset(caps, 0, sizeof(VIDEO_STREAM_CONFIG_CAPS));
    caps->guid = FORMAT_VideoInfo;
    caps->VideoStandard = AnalogVideo_None;
    caps->InputSize.cx = DEFAULT_WIDTH;
    caps->InputSize.cy = DEFAULT_HEIGHT;
    caps->MinCroppingSize.cx = 640;
    caps->MinCroppingSize.cy = 360;
    caps->MaxCroppingSize.cx = 1920;
    caps->MaxCroppingSize.cy = 1080;
    caps->CropGranularityX = 2;
    caps->CropGranularityY = 2;
    caps->MinOutputSize.cx = 640;
    caps->MinOutputSize.cy = 360;
    caps->MaxOutputSize.cx = 1920;
    caps->MaxOutputSize.cy = 1080;
    caps->OutputGranularityX = 2;
    caps->OutputGranularityY = 2;
    caps->StretchTapsX = 1;
    caps->StretchTapsY = 1;
    caps->ShrinkTapsX = 1;
    caps->ShrinkTapsY = 1;
    caps->MinFrameInterval = 166666;  // 60 FPS
    caps->MaxFrameInterval = 1000000; // 10 FPS
    caps->MinBitsPerSecond = 640 * 360 * 24 * 10;
    caps->MaxBitsPerSecond = 1920 * 1080 * 24 * 30;
    return S_OK;
}

HRESULT CFaceShiftPin::StartStreaming() {
    if (!connectedPin_ || !memInputPin_ || !allocator_) return S_FALSE;
    if (streaming_) return S_OK;

    HRESULT hr = allocator_->Commit();
    if (FAILED(hr)) return hr;

    streaming_ = true;
    threadHandle_ = CreateThread(nullptr, 0, StreamThreadProc, this, 0, nullptr);
    return S_OK;
}

HRESULT CFaceShiftPin::StopStreaming() {
    if (!streaming_) return S_OK;
    streaming_ = false;
    if (allocator_) allocator_->Decommit();
    if (threadHandle_) {
        WaitForSingleObject(threadHandle_, 1000);
        CloseHandle(threadHandle_);
        threadHandle_ = nullptr;
    }
    return S_OK;
}

DWORD WINAPI CFaceShiftPin::StreamThreadProc(LPVOID lpParam) {
    auto* pin = static_cast<CFaceShiftPin*>(lpParam);
    pin->RunStreamLoop();
    return 0;
}

void CFaceShiftPin::FillFrameBuffer(BYTE* pDst, int dstW, int dstH, bool bottomUp) {
    HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, SHM_NAME);
    bool gotShmFrame = false;

    if (hMap) {
        void* view = MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, 0);
        if (view) {
            HANDLE hMutex = OpenMutexW(SYNCHRONIZE, FALSE, MUTEX_NAME);
            if (hMutex) WaitForSingleObject(hMutex, 5);

            auto* hdr = reinterpret_cast<const ShmFrameHeader*>(view);
            if (hdr->magic == SHM_MAGIC && hdr->width > 0 && hdr->height > 0 && hdr->width <= 3840 && hdr->height <= 2160) {
                int srcW = static_cast<int>(hdr->width);
                int srcH = static_cast<int>(hdr->height);
                const uint8_t* srcBgra = static_cast<const uint8_t*>(view) + SHM_HEADER_SIZE;

                int dstStride = dstW * 3;
                for (int y = 0; y < dstH; ++y) {
                    int srcY = (y * srcH) / dstH;
                    int outY = bottomUp ? (dstH - 1 - y) : y;
                    BYTE* dstRow = pDst + outY * dstStride;
                    const uint8_t* srcRow = srcBgra + (srcY * srcW * 4);

                    if (srcW == dstW) {
                        for (int x = 0; x < dstW; ++x) {
                            dstRow[x * 3 + 0] = srcRow[x * 4 + 0]; // B
                            dstRow[x * 3 + 1] = srcRow[x * 4 + 1]; // G
                            dstRow[x * 3 + 2] = srcRow[x * 4 + 2]; // R
                        }
                    } else {
                        for (int x = 0; x < dstW; ++x) {
                            int srcX = (x * srcW) / dstW;
                            dstRow[x * 3 + 0] = srcRow[srcX * 4 + 0];
                            dstRow[x * 3 + 1] = srcRow[srcX * 4 + 1];
                            dstRow[x * 3 + 2] = srcRow[srcX * 4 + 2];
                        }
                    }
                }
                gotShmFrame = true;
            }

            if (hMutex) {
                ReleaseMutex(hMutex);
                CloseHandle(hMutex);
            }
            UnmapViewOfFile(view);
        }
        CloseHandle(hMap);
    }

    if (!gotShmFrame) {
        // Clean dark studio standby frame (#060a16) when FaceShift desktop window is closed
        int totalBytes = dstW * dstH * 3;
        for (int i = 0; i < totalBytes; i += 3) {
            pDst[i + 0] = 22; // B
            pDst[i + 1] = 10; // G
            pDst[i + 2] = 6;  // R
        }
    }
}

void CFaceShiftPin::RunStreamLoop() {
    int width = DEFAULT_WIDTH;
    int height = DEFAULT_HEIGHT;
    bool bottomUp = true;

    if (currentMt_.pbFormat && currentMt_.cbFormat >= sizeof(VIDEOINFOHEADER)) {
        auto* vih = reinterpret_cast<const VIDEOINFOHEADER*>(currentMt_.pbFormat);
        if (vih->bmiHeader.biWidth > 0) width = vih->bmiHeader.biWidth;
        if (vih->bmiHeader.biHeight != 0) {
            bottomUp = (vih->bmiHeader.biHeight > 0);
            height = abs(vih->bmiHeader.biHeight);
        }
    }

    REFERENCE_TIME rtNow = 0;
    while (streaming_) {
        DWORD tickStart = GetTickCount();

        IMediaSample* pSample = nullptr;
        HRESULT hr = allocator_->GetBuffer(&pSample, nullptr, nullptr, 0);
        if (SUCCEEDED(hr) && pSample) {
            BYTE* pBuffer = nullptr;
            if (SUCCEEDED(pSample->GetPointer(&pBuffer)) && pBuffer) {
                FillFrameBuffer(pBuffer, width, height, bottomUp);
                pSample->SetActualDataLength(width * height * 3);
                REFERENCE_TIME rtEnd = rtNow + DEFAULT_FRAME_INTERVAL;
                pSample->SetTime(&rtNow, &rtEnd);
                pSample->SetSyncPoint(TRUE);
                rtNow = rtEnd;
                memInputPin_->Receive(pSample);
            }
            pSample->Release();
        }

        DWORD elapsed = GetTickCount() - tickStart;
        if (elapsed < 33) {
            Sleep(33 - elapsed);
        }
    }
}

// ============================================================================
// Class Factory & DLL Registration (HKCU + HKLM)
// ============================================================================
class CFaceShiftClassFactory : public IClassFactory {
public:
    CFaceShiftClassFactory() : refCount_(1) { g_dllRefCount++; }
    virtual ~CFaceShiftClassFactory() { g_dllRefCount--; }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IClassFactory) {
            *ppv = static_cast<IClassFactory*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refCount_); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG r = InterlockedDecrement(&refCount_);
        if (r == 0) delete this;
        return r;
    }

    STDMETHODIMP CreateInstance(IUnknown* pUnkOuter, REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (pUnkOuter) return CLASS_E_NOAGGREGATION;
        auto* filter = new CFaceShiftFilter();
        HRESULT hr = filter->QueryInterface(riid, ppv);
        filter->Release();
        return hr;
    }
    STDMETHODIMP LockServer(BOOL fLock) override {
        if (fLock) g_dllRefCount++;
        else g_dllRefCount--;
        return S_OK;
    }

private:
    long refCount_;
};

// Standard DirectShow FilterData binary blob (Version 2, Merit 0x00600000, 1 Output Pin, MEDIATYPE_Video)
static const BYTE kDefaultFilterData[] = {
    0x02, 0x00, 0x00, 0x00, // Version 2
    0x00, 0x00, 0x60, 0x00, // Merit MERIT_NORMAL (0x00600000)
    0x01, 0x00, 0x00, 0x00, // 1 Pin
    0x00, 0x00, 0x00, 0x00,
    // Pin 0 header
    0x30, 0x73, 0x69, 0x33, // Signature '0si3'
    0x08, 0x00, 0x00, 0x00, // Flags: REG_PINFLAG_B_OUTPUT (0x08)
    0x01, 0x00, 0x00, 0x00, // Instances
    0x01, 0x00, 0x00, 0x00, // 1 Media Type
    0x00, 0x00, 0x00, 0x00, // Mediums
    0x00, 0x00, 0x00, 0x00, // Category offset
    // Media Type 0 header
    0x30, 0x74, 0x79, 0x33, // Signature '0ty3'
    0x00, 0x00, 0x00, 0x00,
    0x30, 0x00, 0x00, 0x00, // MajorType offset (48)
    0x00, 0x00, 0x00, 0x00, // SubType offset (0 = wildcard)
    // GUID MEDIATYPE_Video ({73646976-0000-0010-8000-00AA00389B71}) at offset 48
    0x76, 0x69, 0x64, 0x73, 0x00, 0x00, 0x10, 0x00,
    0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71
};

static bool WriteRegistryTreeForRoot(HKEY hRoot, const wchar_t* dllPath) {
    wchar_t clsidKeyPath[256];
    wsprintfW(clsidKeyPath, L"Software\\Classes\\CLSID\\%s", FILTER_CLSID_STR);

    HKEY hClsidKey = nullptr;
    if (RegCreateKeyExW(hRoot, clsidKeyPath, 0, nullptr, 0, KEY_WRITE, nullptr, &hClsidKey, nullptr) != ERROR_SUCCESS) {
        return false;
    }
    RegSetValueExW(hClsidKey, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(FILTER_NAME),
                   static_cast<DWORD>((wcslen(FILTER_NAME) + 1) * sizeof(wchar_t)));

    HKEY hInproc = nullptr;
    if (RegCreateKeyExW(hClsidKey, L"InprocServer32", 0, nullptr, 0, KEY_WRITE, nullptr, &hInproc, nullptr) == ERROR_SUCCESS) {
        RegSetValueExW(hInproc, nullptr, 0, REG_SZ, reinterpret_cast<const BYTE*>(dllPath),
                       static_cast<DWORD>((wcslen(dllPath) + 1) * sizeof(wchar_t)));
        const wchar_t* threading = L"Both";
        RegSetValueExW(hInproc, L"ThreadingModel", 0, REG_SZ, reinterpret_cast<const BYTE*>(threading),
                       static_cast<DWORD>((wcslen(threading) + 1) * sizeof(wchar_t)));
        RegCloseKey(hInproc);
    }
    RegCloseKey(hClsidKey);

    wchar_t instanceKeyPath[256];
    wsprintfW(instanceKeyPath, L"Software\\Classes\\CLSID\\%s\\Instance\\%s", VCAM_CATEGORY_STR, FILTER_CLSID_STR);

    HKEY hInstKey = nullptr;
    if (RegCreateKeyExW(hRoot, instanceKeyPath, 0, nullptr, 0, KEY_WRITE, nullptr, &hInstKey, nullptr) != ERROR_SUCCESS) {
        return false;
    }
    RegSetValueExW(hInstKey, L"CLSID", 0, REG_SZ, reinterpret_cast<const BYTE*>(FILTER_CLSID_STR),
                   static_cast<DWORD>((wcslen(FILTER_CLSID_STR) + 1) * sizeof(wchar_t)));
    RegSetValueExW(hInstKey, L"FriendlyName", 0, REG_SZ, reinterpret_cast<const BYTE*>(FILTER_NAME),
                   static_cast<DWORD>((wcslen(FILTER_NAME) + 1) * sizeof(wchar_t)));
    RegSetValueExW(hInstKey, L"FilterData", 0, REG_BINARY, kDefaultFilterData, sizeof(kDefaultFilterData));
    RegCloseKey(hInstKey);
    return true;
}

static void DeleteRegistryTreeForRoot(HKEY hRoot) {
    wchar_t inprocPath[256], clsidPath[256], instancePath[256];
    wsprintfW(inprocPath, L"Software\\Classes\\CLSID\\%s\\InprocServer32", FILTER_CLSID_STR);
    wsprintfW(clsidPath, L"Software\\Classes\\CLSID\\%s", FILTER_CLSID_STR);
    wsprintfW(instancePath, L"Software\\Classes\\CLSID\\%s\\Instance\\%s", VCAM_CATEGORY_STR, FILTER_CLSID_STR);

    RegDeleteKeyW(hRoot, inprocPath);
    RegDeleteKeyW(hRoot, clsidPath);
    RegDeleteKeyW(hRoot, instancePath);
}

extern "C" STDAPI DllRegisterServer() {
    wchar_t dllPath[MAX_PATH] = {0};
    if (!GetModuleFileNameW(g_hInst, dllPath, MAX_PATH)) {
        return E_FAIL;
    }

    // Always register in HKCU (succeeds without Admin elevation) and attempt HKLM (system-wide)
    bool okCu = WriteRegistryTreeForRoot(HKEY_CURRENT_USER, dllPath);
    bool okLm = WriteRegistryTreeForRoot(HKEY_LOCAL_MACHINE, dllPath);

    return (okCu || okLm) ? S_OK : E_ACCESSDENIED;
}

extern "C" STDAPI DllUnregisterServer() {
    DeleteRegistryTreeForRoot(HKEY_CURRENT_USER);
    DeleteRegistryTreeForRoot(HKEY_LOCAL_MACHINE);
    return S_OK;
}

extern "C" STDAPI DllGetClassObject(REFCLSID rclsid, REFIID riid, LPVOID* ppv) {
    if (!ppv) return E_POINTER;
    if (rclsid != CLSID_FaceShiftVirtualCam) return CLASS_E_CLASSNOTAVAILABLE;
    auto* factory = new CFaceShiftClassFactory();
    HRESULT hr = factory->QueryInterface(riid, ppv);
    factory->Release();
    return hr;
}

extern "C" STDAPI DllCanUnloadNow() {
    return (g_dllRefCount.load() == 0) ? S_OK : S_FALSE;
}

BOOL WINAPI DllMain(HINSTANCE hinstDLL, DWORD fdwReason, LPVOID /*lpvReserved*/) {
    if (fdwReason == DLL_PROCESS_ATTACH) {
        g_hInst = hinstDLL;
        DisableThreadLibraryCalls(hinstDLL);
    }
    return TRUE;
}

